from __future__ import annotations

import asyncio
import io
import logging
import re
import secrets
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Protocol, cast
from uuid import UUID

import aiohttp
import qrcode  # type: ignore[import-untyped]
from aiohttp import web
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps, ImageStat

from .config import DEFAULT_PRESENTATION, Presentation, RelaySettings
from .immich import Asset, AssetUnavailable, MediaType, Preview

logger = logging.getLogger(__name__)

ALLOWED_IMAGE_TYPES = {
    "image/avif",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/webp",
}
ALLOWED_VIDEO_TYPES = {"video/mp4"}
SAFE_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "private, max-age=60",
    "X-Content-Type-Options": "nosniff",
}
MAX_IMAGE_PIXELS = 40_000_000
PREVIEW_CACHE_SIZE = 3


class PreviewSource(Protocol):
    async def fetch_preview(self, asset_id: UUID, max_bytes: int | None = None) -> Preview: ...

    async def fetch_location(self, asset_id: UUID) -> str | None: ...

    async def fetch_metadata(self, asset_id: UUID) -> tuple[str | None, str | None]: ...

    async def open_video(
        self, asset_id: UUID, method: str, range_header: str | None
    ) -> aiohttp.ClientResponse: ...


@dataclass(frozen=True, slots=True)
class Capability:
    asset_id: UUID
    expires_at: float
    preview: Preview | None
    media_type: MediaType = MediaType.IMAGE
    pinned: bool = False


@dataclass(frozen=True, slots=True)
class QrPlacement:
    size: float
    position: str
    inset_x: int
    inset_y: int
    opacity: int
    lossless: bool
    quiet_zone: int
    url: str | None = None


DEFAULT_QR_PLACEMENT = QrPlacement(2, "bottom-left", 36, 36, 75, False, 4)


type FrameKey = tuple[UUID, QrPlacement | None, str | None, Presentation, tuple[UUID, ...]]


@dataclass(frozen=True, slots=True)
class RenderedFrame(Preview):
    companion: UUID | None = None


class ImageRelay:
    def __init__(
        self,
        settings: RelaySettings,
        source: PreviewSource,
        *,
        clock: Callable[[], float] = time.monotonic,
        max_tokens: int = 32,
        dashboard_url: str | Callable[[str], str] | None = None,
    ) -> None:
        self._settings = settings
        self._source = source
        self._clock = clock
        self._max_tokens = max_tokens
        self._tokens: OrderedDict[str, Capability] = OrderedDict()
        self._previews: OrderedDict[FrameKey, Preview] = OrderedDict()
        self._preview_tasks: dict[FrameKey, asyncio.Task[Preview]] = {}
        self._dashboard_url = dashboard_url
        self._web_qrs: dict[tuple[float, int, str], Image.Image] = {}
        self._semaphore = asyncio.Semaphore(settings.max_concurrent)
        self._stream_semaphore = asyncio.Semaphore(settings.max_concurrent)
        self._app = web.Application(client_max_size=1024)
        self._app.router.add_route("*", "/image/{token}", self._handle)
        self._app.router.add_route("*", "/video/{token}", self._handle)
        self._runner: web.AppRunner | None = None
        self._closed = False
        self._active_mints: set[asyncio.Task[object]] = set()

    @property
    def app(self) -> web.Application:
        return self._app

    def transfer_capabilities_to(self, target: ImageRelay) -> None:
        """Preserve receiver retries when replacing a relay on the same listener."""
        self._purge()
        target._purge()
        target._tokens.update(self._tokens)
        target._trim_tokens()

    def companion_for(self, url: str) -> UUID | None:
        capability = self._tokens.get(self._token_from_url(url))
        if capability and isinstance(capability.preview, RenderedFrame):
            return capability.preview.companion
        return None

    def confirm(self, url: str) -> None:
        token = self._token_from_url(url)
        capability = self._tokens.get(token)
        if capability is not None:
            self._tokens[token] = replace(capability, pinned=True)
            self._tokens.move_to_end(token)

    def retire(self, url: str) -> None:
        token = self._token_from_url(url)
        capability = self._tokens.get(token)
        if capability is not None:
            self._tokens[token] = replace(capability, pinned=False)
        self._purge()

    async def preload(
        self,
        asset: Asset | UUID,
        *,
        room: str = "default",
        show_web_qr: bool = False,
        web_qr_size: float = 2,
        web_qr_position: str = "bottom-left",
        web_qr_inset_x: int = 36,
        web_qr_inset_y: int = 36,
        web_qr_opacity: int = 75,
        web_qr_lossless: bool = False,
        web_qr_quiet_zone: int = 4,
        show_device_time: bool = False,
        presentation: Presentation = DEFAULT_PRESENTATION,
        companions: tuple[UUID, ...] = (),
    ) -> None:
        """Fetch and normalize an image before the receiver needs it."""
        if isinstance(asset, Asset) and asset.media_type is MediaType.VIDEO:
            return
        await self._get_preview(
            asset.id if isinstance(asset, Asset) else asset,
            room=room,
            show_web_qr=show_web_qr,
            web_qr_size=web_qr_size,
            web_qr_position=web_qr_position,
            web_qr_inset_x=web_qr_inset_x,
            web_qr_inset_y=web_qr_inset_y,
            web_qr_opacity=web_qr_opacity,
            web_qr_lossless=web_qr_lossless,
            web_qr_quiet_zone=web_qr_quiet_zone,
            show_device_time=show_device_time,
            presentation=presentation,
            companions=companions,
        )

    preload_media = preload

    async def mint(
        self,
        asset: Asset | UUID,
        *,
        room: str = "default",
        show_web_qr: bool = False,
        web_qr_size: float = 2,
        web_qr_position: str = "bottom-left",
        web_qr_inset_x: int = 36,
        web_qr_inset_y: int = 36,
        web_qr_opacity: int = 75,
        web_qr_lossless: bool = False,
        web_qr_quiet_zone: int = 4,
        show_device_time: bool = False,
        presentation: Presentation = DEFAULT_PRESENTATION,
        companions: tuple[UUID, ...] = (),
    ) -> tuple[str, str]:
        if self._closed:
            raise AssetUnavailable("media relay is closed")
        self._purge()
        media = asset if isinstance(asset, Asset) else Asset(asset)
        preview = (
            await self._get_preview(
                media.id,
                room=room,
                show_web_qr=show_web_qr,
                web_qr_size=web_qr_size,
                web_qr_position=web_qr_position,
                web_qr_inset_x=web_qr_inset_x,
                web_qr_inset_y=web_qr_inset_y,
                web_qr_opacity=web_qr_opacity,
                web_qr_lossless=web_qr_lossless,
                web_qr_quiet_zone=web_qr_quiet_zone,
                show_device_time=show_device_time,
                presentation=presentation,
                companions=companions,
            )
            if media.media_type is MediaType.IMAGE
            else None
        )
        if self._closed:
            raise AssetUnavailable("media relay is closed")
        token = secrets.token_urlsafe(24)
        self._tokens[token] = Capability(
            media.id,
            self._clock() + self._settings.token_lifetime,
            preview,
            media.media_type,
        )
        self._trim_tokens()
        path = "video" if media.media_type is MediaType.VIDEO else "image"
        content_type = "video/mp4" if preview is None else preview.content_type
        return f"{self._settings.advertised_base_url}/{path}/{token}", content_type

    mint_media = mint

    async def _get_preview(
        self,
        asset_id: UUID,
        *,
        room: str = "default",
        show_web_qr: bool = False,
        web_qr_size: float = 2,
        web_qr_position: str = "bottom-left",
        web_qr_inset_x: int = 36,
        web_qr_inset_y: int = 36,
        web_qr_opacity: int = 75,
        web_qr_lossless: bool = False,
        web_qr_quiet_zone: int = 4,
        show_device_time: bool = False,
        presentation: Presentation = DEFAULT_PRESENTATION,
        companions: tuple[UUID, ...] = (),
    ) -> Preview:
        if self._closed:
            raise AssetUnavailable("image relay is closed")
        placement = (
            QrPlacement(
                web_qr_size,
                web_qr_position,
                web_qr_inset_x,
                web_qr_inset_y,
                web_qr_opacity,
                web_qr_lossless,
                web_qr_quiet_zone,
                self._dashboard_url(room) if callable(self._dashboard_url) else self._dashboard_url,
            )
            if show_web_qr
            else None
        )
        device_time = datetime.now().astimezone().strftime("%H:%M") if show_device_time else None
        key: FrameKey = (asset_id, placement, device_time, presentation, companions)
        preview = self._previews.get(key)
        if preview is not None:
            self._previews.move_to_end(key)
            return preview
        task = self._preview_tasks.get(key)
        if task is None:
            task = asyncio.create_task(self._fetch_preview(*key), name="image-preview-fetch")
            self._preview_tasks[key] = task
            self._active_mints.add(task)
        try:
            preview = await asyncio.shield(task)
        finally:
            if task.done():
                self._preview_tasks.pop(key, None)
                self._active_mints.discard(task)
        self._previews[key] = preview
        self._previews.move_to_end(key)
        while len(self._previews) > PREVIEW_CACHE_SIZE:
            self._previews.popitem(last=False)
        return preview

    async def _photo_metadata(
        self, asset_id: UUID, presentation: Presentation
    ) -> tuple[str | None, str | None]:
        if not (presentation.show_location or presentation.show_date):
            return None, None
        fetch_metadata = getattr(self._source, "fetch_metadata", None)
        try:
            if fetch_metadata is not None:
                location, date = await fetch_metadata(asset_id)
                return location, date
            fetch_location = getattr(self._source, "fetch_location", None)
            if presentation.show_location and fetch_location is not None:
                return await fetch_location(asset_id), None
        except Exception:
            logger.warning("asset_metadata_fetch_failed")
        return None, None

    async def _fetch_preview(
        self,
        asset_id: UUID,
        placement: QrPlacement | None,
        device_time: str | None,
        presentation: Presentation,
        companions: tuple[UUID, ...],
    ) -> Preview:
        async with self._semaphore:
            preview = await self._source.fetch_preview(asset_id, self._settings.max_response_bytes)
            if preview.content_type not in ALLOWED_IMAGE_TYPES:
                raise AssetUnavailable("asset preview is not a supported image type")
            location, date = await self._photo_metadata(asset_id, presentation)
            right_metadata: tuple[str | None, str | None] = (None, None)
            right = None
            companion = None
            if (
                presentation.pair_portraits
                and companions
                and await asyncio.to_thread(_portrait, preview)
            ):
                try:
                    async with asyncio.timeout(3):
                        for candidate in dict.fromkeys(companions):
                            if candidate == asset_id:
                                continue
                            try:
                                second = await self._source.fetch_preview(
                                    candidate, self._settings.max_response_bytes
                                )
                                right = await asyncio.to_thread(
                                    _portrait_panel, second, presentation
                                )
                            except Exception:
                                logger.warning("companion_preview_unavailable")
                                continue
                            if right is not None:
                                companion = candidate
                                right_metadata = await self._photo_metadata(candidate, presentation)
                                break
                except TimeoutError:
                    logger.debug("portrait_lookahead_timed_out")
            if placement:
                scale = presentation.dimensions[1] / 720
                placement = replace(
                    placement,
                    size=placement.size * scale,
                    inset_x=round(placement.inset_x * scale),
                    inset_y=round(placement.inset_y * scale),
                )
            qr = (
                self._web_qr(placement.size, placement.quiet_zone, placement.url)
                if placement is not None
                else None
            )
            return await asyncio.to_thread(
                _normalize_preview,
                preview,
                location,
                date,
                qr,
                placement,
                device_time,
                presentation,
                right,
                companion,
                right_metadata,
            )

    def _web_qr(self, size: float, quiet_zone: int, url: str | None) -> Image.Image | None:
        if url is None:
            return None
        key = (size, quiet_zone, url)
        qr = self._web_qrs.get(key)
        if qr is None:
            if len(self._web_qrs) >= 8:
                self._web_qrs.clear()
            qr = _make_qr(url, size, quiet_zone)
            self._web_qrs[key] = qr
        return qr

    async def start(self) -> None:
        if self._runner is not None:
            return
        self._closed = False
        self._runner = web.AppRunner(self._app, access_log=None)
        await self._runner.setup()
        site = web.TCPSite(self._runner, self._settings.bind_host, self._settings.port)
        try:
            await site.start()
        except BaseException:
            await self.close()
            raise

    async def close(self) -> None:
        self._closed = True
        active = list(self._active_mints)
        for task in active:
            task.cancel()
        if active:
            await asyncio.gather(*active, return_exceptions=True)
        runner, self._runner = self._runner, None
        if runner is not None:
            await runner.cleanup()
        self._tokens.clear()
        self._previews.clear()
        self._preview_tasks.clear()

    async def _handle(self, request: web.Request) -> web.StreamResponse:
        logger.info("media_requested")
        if request.method not in {"GET", "HEAD"}:
            return web.Response(status=405, headers={"Allow": "GET, HEAD", **SAFE_HEADERS})
        capability = self._tokens.get(request.match_info["token"])
        if capability is None or (not capability.pinned and capability.expires_at <= self._clock()):
            return web.Response(status=404, headers=SAFE_HEADERS)
        if capability.media_type is MediaType.VIDEO:
            async with self._stream_semaphore:
                return await self._handle_video(request, capability)
        preview = capability.preview
        if preview is None or preview.content_type not in ALLOWED_IMAGE_TYPES:
            return web.Response(status=502, headers=SAFE_HEADERS)
        headers = {"Content-Type": preview.content_type, "Content-Length": str(len(preview.body))}
        headers.update(SAFE_HEADERS)
        return web.Response(body=b"" if request.method == "HEAD" else preview.body, headers=headers)

    async def _handle_video(
        self, request: web.Request, capability: Capability
    ) -> web.StreamResponse:
        range_header = request.headers.get("Range")
        if (
            range_header is not None
            and re.fullmatch(r"bytes=(?:\d+-\d*|-\d+)", range_header) is None
        ):
            return web.Response(status=416, headers=SAFE_HEADERS)
        try:
            upstream = await self._source.open_video(
                capability.asset_id, request.method, range_header
            )
        except AssetUnavailable:
            return web.Response(status=404, headers=SAFE_HEADERS)
        except Exception:
            logger.warning("video_stream_open_failed")
            return web.Response(status=502, headers=SAFE_HEADERS)
        async with upstream:
            content_type = upstream.headers.get("Content-Type", "").split(";", 1)[0].lower()
            if upstream.status != 416 and content_type not in ALLOWED_VIDEO_TYPES:
                return web.Response(status=502, headers=SAFE_HEADERS)
            headers = dict(SAFE_HEADERS)
            for name in ("Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"):
                value = upstream.headers.get(name)
                if value is not None:
                    headers[name] = value
            headers.setdefault("Accept-Ranges", "bytes")
            if upstream.status == 416 or request.method == "HEAD":
                return web.Response(status=upstream.status, headers=headers)
            response = web.StreamResponse(status=upstream.status, headers=headers)
            await response.prepare(request)
            try:
                async for chunk in upstream.content.iter_chunked(64 * 1024):
                    await response.write(chunk)
            except (aiohttp.ClientError, ConnectionError, TimeoutError):
                logger.info("video_stream_interrupted")
            return response

    def _purge(self) -> None:
        now = self._clock()
        expired = [
            token
            for token, item in self._tokens.items()
            if not item.pinned and item.expires_at <= now
        ]
        for token in expired:
            self._tokens.pop(token, None)

    def _trim_tokens(self) -> None:
        while len(self._tokens) > self._max_tokens:
            removable = next(
                (token for token, capability in self._tokens.items() if not capability.pinned),
                None,
            )
            if removable is None:
                break
            self._tokens.pop(removable)

    def _token_from_url(self, url: str) -> str:
        for path in ("image", "video"):
            prefix = f"{self._settings.advertised_base_url}/{path}/"
            if url.startswith(prefix):
                return url.removeprefix(prefix)
        return ""


def _portrait(preview: Preview) -> bool:
    try:
        with Image.open(io.BytesIO(preview.body)) as source:
            width, height = source.size
            if width * height > MAX_IMAGE_PIXELS:
                return False
            if source.getexif().get(274) in (5, 6, 7, 8):
                width, height = height, width
            return height > width
    except (OSError, ValueError, Image.DecompressionBombError):
        return False


@dataclass(frozen=True, slots=True)
class _Panel:
    photo: Image.Image
    background: Image.Image | None = None


def _panel(preview: Preview, size: tuple[int, int], style: str) -> _Panel:
    with Image.open(io.BytesIO(preview.body)) as source:
        if source.width * source.height > MAX_IMAGE_PIXELS:
            raise AssetUnavailable("asset preview dimensions exceed the safety limit")
        image = ImageOps.exif_transpose(source)
        if image.mode != "RGB":
            image = image.convert("RGB")
        if style == "fill":
            return _Panel(ImageOps.fit(image, size, Image.Resampling.LANCZOS))
        background = None
        if style == "blur":
            background = ImageOps.fit(image, (size[0] // 8, size[1] // 8))
        scale = min(size[0] / image.width, size[1] / image.height)
        fitted = (max(1, round(image.width * scale)), max(1, round(image.height * scale)))
        photo = image.resize(fitted, Image.Resampling.LANCZOS)
        return _Panel(photo, background)


def _compose_panels(size: tuple[int, int], panels: tuple[_Panel, ...]) -> Image.Image:
    if len(panels) == 1 and panels[0].photo.size == size:
        return panels[0].photo
    width, height = size
    step = width // len(panels)
    if panels[0].background is not None:
        # Blur across the join at low resolution, before adding either sharp photo.
        small = Image.new("RGB", (width // 8, height // 8))
        for index, panel in enumerate(panels):
            if panel.background is not None:
                small.paste(panel.background, (index * step // 8, 0))
        background = small.filter(ImageFilter.GaussianBlur(height / 200))
        canvas = background.point(lambda x: x * 0.6).resize(size)
    else:
        canvas = Image.new("RGB", size, "black")
    for index, panel in enumerate(panels):
        photo = panel.photo
        x = index * step + (step - photo.width) // 2
        canvas.paste(photo, (x, (height - photo.height) // 2))
    return canvas


def _portrait_panel(preview: Preview, presentation: Presentation) -> _Panel | None:
    if preview.content_type not in ALLOWED_IMAGE_TYPES or not _portrait(preview):
        return None
    width, height = presentation.dimensions
    return _panel(preview, (width // 2, height), presentation.photo_fit)


def _normalize_preview(
    preview: Preview,
    location: str | None = None,
    date: str | None = None,
    web_qr: Image.Image | None = None,
    qr_placement: QrPlacement | None = None,
    device_time: str | None = None,
    presentation: Presentation = DEFAULT_PRESENTATION,
    right: _Panel | None = None,
    companion: UUID | None = None,
    right_metadata: tuple[str | None, str | None] = (None, None),
) -> Preview:
    size = presentation.dimensions
    half = (size[0] // 2, size[1])
    try:
        left = _panel(preview, half if right else size, presentation.photo_fit)
        image = _compose_panels(size, (left, right) if right else (left,))
        position = presentation.caption_position
        edge, side = position.split("-")
        if web_qr is not None and qr_placement is not None:
            if position == qr_placement.position or (
                right and qr_placement.position.startswith(edge)
            ):
                position = ("top-" if edge == "bottom" else "bottom-") + side
        captions = [(location, date)]
        if right:
            captions.append(right_metadata)
        clock_panel = 1 if right and side == "right" else 0
        for index, (place, taken) in enumerate(captions):
            _draw_metadata(
                image,
                place if presentation.show_location else None,
                taken if presentation.show_date else None,
                device_time if index == clock_panel else None,
                position,
                presentation.caption_size,
                panel=index if right else None,
            )
        if web_qr is not None and qr_placement is not None:
            _draw_web_qr(image, web_qr, qr_placement, presentation.web_qr_caption)
        output = io.BytesIO()
        if qr_placement is not None and qr_placement.lossless:
            image.save(output, format="PNG", optimize=True)
            content_type = "image/png"
        else:
            image.save(output, format="JPEG", quality=90, optimize=True)
            content_type = "image/jpeg"
    except (OSError, ValueError, Image.DecompressionBombError):
        raise AssetUnavailable("asset preview is not a valid image") from None
    return RenderedFrame(output.getvalue(), content_type, companion if right else None)


type CaptionFont = ImageFont.FreeTypeFont | ImageFont.ImageFont


def _caption_font(pixels: int, *, emphasis: bool = False) -> CaptionFont:
    weight = "Semibold" if emphasis else "Regular"
    for path in (
        f"/usr/share/fonts/truetype/lato/Lato-{weight}.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ):
        try:
            return ImageFont.truetype(path, pixels)
        except OSError:
            continue
    return ImageFont.load_default(size=pixels)


def _draw_metadata(
    image: Image.Image,
    location: str | None,
    date: str | None,
    device_time: str | None = None,
    position: str = "bottom-right",
    size: str = "medium",
    *,
    panel: int | None = None,
) -> None:
    scale = image.height / 720 * {"small": 0.8, "medium": 1, "large": 1.3}[size]
    margin = image.height // 18
    available = image.width // 2 - margin * 2
    rows: list[tuple[str, CaptionFont, int, int, int, int, int]] = []
    height = width = 0
    for value, pixels, gap, opacity, emphasis in (
        (device_time, 48, 0, 255, False),
        (location, 26, 15, 255, True),
        (date, 22, 9 if location else 15, 235, False),
    ):
        if not value or not value.strip():
            continue
        text = " ".join(value.split())[:120]
        font = _caption_font(round(pixels * scale), emphasis=emphasis)
        while len(text) > 1 and font.getlength(text) > available:
            text = text.removesuffix("…")[:-1].rstrip() + "…"
        # Align visible letter edges, accounting for each font's bearings and descenders.
        x0, y0, x1, y1 = map(round, font.getbbox(text))
        if rows:
            height += round(gap * scale)
        rows.append((text, font, x0, y0, x1 - x0, height, opacity))
        height += y1 - y0
        width = max(width, x1 - x0)
    if not rows:
        return

    # Feather the corner locally so bright areas stay legible without a visible box.
    panel_width = image.width if panel is None else image.width // 2
    w = min(panel_width, width + margin + round(190 * scale))
    h = height + margin + round(150 * scale)
    left = position.endswith("left")
    top = position.startswith("top")
    x_start = (panel or 0) * panel_width
    origin = (x_start if left else x_start + panel_width - w, 0 if top else image.height - h)
    bounds = (*origin, origin[0] + w, origin[1] + h)
    corner = image.crop(bounds)
    shade = Image.radial_gradient("L").crop((0, 0, 128, 128))
    shade = shade.point(lambda r: 170 * max(0, 1 - (r / 180) ** 3) ** 2).resize((w, h))
    if left:
        shade = ImageOps.mirror(shade)
    if top:
        shade = ImageOps.flip(shade)
    corner.paste("black", (0, 0, w, h), shade)
    ink = Image.new("L", (w, h))
    draw = ImageDraw.Draw(ink)
    for text, font, x0, y0, row_width, offset, opacity in rows:
        x = margin if left else w - margin - row_width
        y = (margin if top else h - margin - height) + offset
        draw.text((x - x0, y - y0), text, font=font, fill=opacity)
    shadow = ink.filter(ImageFilter.GaussianBlur(2.5 * scale))
    dy = round(2 * scale)
    corner.paste("black", (0, dy, w, h + dy), shadow)
    corner.paste("white", (0, 0, w, h), ink)
    image.paste(corner, origin)


def _draw_location(image: Image.Image, location: str) -> None:
    _draw_metadata(image, location, None)


def _draw_web_qr(
    image: Image.Image,
    qr: Image.Image,
    placement: QrPlacement = DEFAULT_QR_PLACEMENT,
    caption: bool = False,
) -> None:
    padding = max(2, qr.width // 12)
    width, height = qr.width + padding * 2, qr.height + padding * 2
    label = "Scan to control\nthe slideshow"
    font = ImageFont.load_default(size=image.height // 42)
    if caption:
        text_width = max(font.getlength(line) for line in label.splitlines())
        width = max(width, round(text_width) + 2 * padding)
        height += image.height // 16
    left = (
        placement.inset_x
        if placement.position.endswith("left")
        else image.width - width - placement.inset_x
    )
    top = (
        placement.inset_y
        if placement.position.startswith("top")
        else image.height - height - placement.inset_y
    )
    left = min(max(0, left), image.width - width)
    top = min(max(0, top), image.height - height)
    sample = image.crop((left, top, left + width, top + height)).convert("L")
    luminance = ImageStat.Stat(sample).mean[0]
    dark_background = luminance < 145
    opacity = placement.opacity / 100
    background_alpha = round((155 if dark_background else 175) * opacity)
    background = (
        (0, 0, 0, background_alpha) if dark_background else (255, 255, 255, background_alpha)
    )

    badge = Image.new("RGBA", (width, height))
    draw = ImageDraw.Draw(badge)
    draw.rounded_rectangle(
        (0, 0, width - 1, height - 1), radius=max(4, padding * 2), fill=background
    )
    qr_surface = Image.new("RGBA", qr.size, (255, 255, 255, 255))
    offset = ((width - qr.width) // 2, padding)
    badge.paste(qr_surface, offset)
    module_mask = ImageOps.invert(qr.convert("L"))
    modules = Image.new("RGBA", qr.size, (0, 0, 0, 255))
    badge.paste(modules, offset, module_mask)
    if caption:
        draw.multiline_text(
            (width // 2, qr.height + padding + image.height // 32),
            label,
            font=font,
            anchor="mm",
            align="center",
            fill="white",
            stroke_width=max(1, image.height // 720),
            stroke_fill="black",
        )
    image.paste(badge, (left, top), badge)


def _make_qr(url: str, size: float = 1, quiet_zone: int = 4) -> Image.Image:
    render_scale = 8
    code = qrcode.QRCode(
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=render_scale,
        border=quiet_zone,
    )
    code.add_data(url)
    code.make(fit=True)
    image = cast(
        Image.Image, code.make_image(fill_color="black", back_color="white").convert("RGB")
    )
    target = max(1, round(image.width * size / render_scale))
    return image.resize((target, target), Image.Resampling.NEAREST)
