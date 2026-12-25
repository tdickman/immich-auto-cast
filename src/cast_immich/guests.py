from __future__ import annotations

import asyncio
import io
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from uuid import UUID

from aiohttp import web
from PIL import Image, ImageOps

from .coordinator import Command, CommandResult, State
from .history import HistoryError
from .immich import AssetUnavailable, ImmichError, PhotoSource, SourceKind
from .invites import Invites
from .runtime import RuntimeSupervisor, ServiceGraph

COOKIE = "cast-guest"
LIFETIME = 2 * 3600


@dataclass
class Session:
    invites: Invites
    room: str
    expires: float
    csrf: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    album: str = ""
    page: int = 1
    photos: list[UUID] = field(default_factory=list)
    hearts: set[UUID] = field(default_factory=set)


def clean_preview(data: bytes) -> bytes:
    # Never forward embedded EXIF (including GPS coordinates) to visitors.
    with Image.open(io.BytesIO(data)) as source:
        if source.width * source.height > 40_000_000:
            raise ValueError
        source.thumbnail((2048, 2048))
        image = ImageOps.exif_transpose(source).convert("RGB")
        result = io.BytesIO()
        image.save(result, "JPEG", quality=90)
        return result.getvalue()


class Guests:
    def __init__(
        self,
        supervisor: RuntimeSupervisor,
        check: Callable[[web.Request, str | None], web.Response | None],
    ):
        self.supervisor = supervisor
        self.check = check
        self.sessions: dict[str, Session] = {}
        self.limit = asyncio.Semaphore(4)

    def shared_rooms(self, graph: ServiceGraph) -> dict[str, str]:
        shared = {
            room["id"]
            for room in self.supervisor.config_snapshot.form_values["outputs"]
            if room["show_web_qr"]
        }
        return {o.id: o.name for o in graph.output_snapshots if o.id in shared}

    async def handle(self, request: web.Request) -> web.Response:
        graph = self.supervisor.guest_graph
        now = time.monotonic()
        self.sessions = {
            k: s
            for k, s in self.sessions.items()
            if graph and s.invites is graph.invites and s.expires > now
        }
        if graph is None:
            raise web.HTTPUnauthorized
        action = request.match_info["action"]
        session = self.sessions.get(request.cookies.get(COOKIE, ""))
        if action == "join" and request.method == "POST":
            failure = self.check(request, None)
            if failure is not None:
                return failure
            rooms = self.shared_rooms(graph)
            room = request.query.get("room")
            if room is None:
                room = session.room if session and session.room in rooms else next(iter(rooms), "")
            if room not in rooms:
                raise web.HTTPNotFound
            if session and session.room == room:
                return web.json_response({"joined": True})
            if session:
                self.sessions.pop(request.cookies[COOKIE], None)
            if len(self.sessions) >= 256:
                raise web.HTTPTooManyRequests
            session = Session(graph.invites, room, now + LIFETIME)
            key = secrets.token_urlsafe(32)
            self.sessions[key] = session
            response = web.json_response({"joined": True})
            response.set_cookie(
                COOKIE,
                key,
                path="/g",
                httponly=True,
                samesite="Strict",
                secure=request.secure,
                max_age=LIFETIME,
            )
            return response
        if not session:
            raise web.HTTPUnauthorized
        if request.method == "POST":
            failure = self.check(request, session.csrf)
            if failure is not None:
                return failure
        elif request.method != "GET":
            raise web.HTTPForbidden
        try:
            async with self.limit:
                if self.supervisor.guest_graph is not graph:
                    raise web.HTTPUnauthorized
                result = await self.dispatch(request, action, session, graph)
                if self.supervisor.guest_graph is not graph:
                    raise web.HTTPUnauthorized
                return result
        except (HistoryError, ImmichError, OSError, Image.DecompressionBombError):
            raise web.HTTPServiceUnavailable from None
        except ValueError:
            raise web.HTTPBadRequest from None

    async def dispatch(
        self, req: web.Request, action: str, s: Session, graph: ServiceGraph
    ) -> web.Response:
        room = s.room
        settings = next(
            (v for v in self.supervisor.config_snapshot.form_values["outputs"] if v["id"] == room),
            None,
        )
        output = next((o for o in graph.output_snapshots if o.id == room), None)
        if not settings or not settings["show_web_qr"] or not output:
            raise web.HTTPUnauthorized
        c = output.coordinator
        owned = c.state is State.OWNED
        allowed = settings["guest_controls"] and owned and c.autocast_enabled
        approved = set(settings["guest_albums"].split(",")) - {""}
        album = req.query.get("album", "")
        if req.method == "GET" and action == "albums":
            return web.json_response(
                [
                    {"id": str(a.id), "name": a.name}
                    for a in await graph.albums()
                    if str(a.id) in approved
                ]
                if approved
                else []
            )
        if req.method == "GET" and action == "page":
            page = int(req.query.get("page", "1"))
            if album not in approved or not 1 <= page <= 100000:
                raise web.HTTPForbidden
            photos, more = await graph.guest_page(UUID(album), page)
            s.album, s.page, s.photos = album, page, photos
            return web.json_response({"photos": list(map(str, photos)), "more": more})
        current = c.current_asset if owned else None
        history: dict[UUID, str] = {}
        if settings["guest_history"] and action in {"status", "photo", "info", "heart", "show"}:
            state = await self.supervisor.history_snapshot(room)
            for record in state.records:
                photo = UUID(record.asset_id)
                if photo != current and record.load_id != c.current_load_id:
                    history.setdefault(photo, record.event_id)
        if req.method == "GET" and action == "status":
            return web.json_response(
                {
                    "room": output.name,
                    "room_id": room,
                    "rooms": self.shared_rooms(graph),
                    "csrf": s.csrf,
                    "controls": allowed,
                    "playing": c.rotation_enabled,
                    "current": str(current) if current else None,
                    "history": list(map(str, history)),
                    "details": settings["guest_details"],
                    "hearts": list(map(str, s.hearts)),
                    "count": sum(
                        1
                        for other in self.sessions.values()
                        if other.room == room and current in other.hearts
                    ),
                    "source": str(c.source.id) if str(c.source.id) in approved else "",
                    "search_query": c.search_query,
                }
            )
        asset = UUID(req.query["id"]) if "id" in req.query else None
        if (
            asset is not None
            and asset != current
            and asset not in history
            and asset not in s.photos
        ):
            raise web.HTTPForbidden
        if req.method == "GET" and asset:
            if action == "photo":
                preview = await graph.guest_preview(asset)
                return web.Response(
                    body=await asyncio.to_thread(clean_preview, preview.body),
                    content_type="image/jpeg",
                )
            if action == "info" and settings["guest_details"]:
                return web.json_response(await graph.guest_info(asset))
        if req.method != "POST":
            raise web.HTTPForbidden
        if action == "leave":
            self.sessions.pop(req.cookies[COOKIE], None)
            return web.json_response({})
        if action == "heart" and asset:
            if asset in s.hearts:
                s.hearts.remove(asset)
            elif len(s.hearts) < 1000:
                s.hearts.add(asset)
            else:
                raise web.HTTPConflict
            return web.json_response({})
        if not allowed:
            raise web.HTTPForbidden
        if action == "search":
            body = await req.json()
            query = body.get("query") if isinstance(body, dict) else None
            if not isinstance(query, str) or not 1 <= len(query.strip()) <= 200:
                raise web.HTTPBadRequest
            source = PhotoSource(SourceKind.SEARCH, query=query.strip())
            try:
                await graph.check_guest_search(source)
            except AssetUnavailable:
                raise web.HTTPUnprocessableEntity from None
            if not await graph.select_source(room, source):
                raise web.HTTPConflict
            return web.json_response({})
        key = secrets.token_hex(16)
        if action in {"next", "pause", "enable"}:
            result = await graph.command(room, Command(action), key)
        elif action == "show" and asset in history:
            result = await graph.seek(room, "history", history[asset], key)
        elif action == "show" and asset and asset in s.photos and s.album in approved:
            photos, _ = await graph.guest_page(UUID(s.album), s.page)
            if asset not in photos:
                raise web.HTTPConflict
            result = await graph.seek(room, "approved", str(asset), key)
        elif action == "select" and album in approved:
            if not await graph.select_source(room, UUID(album)):
                raise web.HTTPConflict
            return web.json_response({})
        else:
            raise web.HTTPForbidden
        if result not in {CommandResult.APPLIED, CommandResult.ALREADY_APPLIED}:
            raise web.HTTPConflict
        return web.json_response({})
