from dataclasses import replace
from typing import Any
from uuid import UUID

from aiohttp.test_utils import TestClient, TestServer
from test_web import FakeSupervisor

from cast_immich.coordinator import CommandResult, State
from cast_immich.immich import Preview
from cast_immich.invites import Invites
from cast_immich.web import create_management_app

ALBUM = UUID(int=7)
PHOTO = UUID(int=17)
CURRENT = UUID(int=23)


class GuestFixture(FakeSupervisor):
    def __init__(self) -> None:
        super().__init__()
        self.guest_graph = self
        self.invites = Invites("http://localhost:9905/g")
        self.settings = self.config_snapshot.form_values["outputs"][0]
        self.settings.update(show_web_qr=True, guest_albums=str(ALBUM))
        self.command_result = CommandResult.APPLIED
        output = self.snapshot.outputs[0]
        self.output_snapshots = (
            replace(
                output,
                coordinator=replace(output.coordinator, state=State.OWNED, current_asset=CURRENT),
            ),
        )
        self.snapshot = replace(self.snapshot, outputs=self.output_snapshots)

    async def guest_page(self, album: UUID, page: int) -> tuple[list[UUID], bool]:
        assert album == ALBUM
        return [PHOTO], False

    async def guest_info(self, asset: UUID) -> list[str]:
        return ["Bristol", "Holiday"]

    async def guest_preview(self, asset: UUID) -> Preview:
        from importlib.resources import files

        return Preview(
            files("cast_immich").joinpath("static", "guest.png").read_bytes(), "image/png"
        )


async def test_guest_boundaries_and_expiry() -> None:
    host = GuestFixture()
    client: TestClient[Any, Any] = TestClient(
        TestServer(create_management_app(host, password="secret"))
    )
    async with client:
        origin = str(client.make_url("/")).rstrip("/")
        headers = {"Origin": origin, "X-Cast-Immich-Request": "1", "X-CSRF-Token": "wrong"}

        async def send(action: str) -> int:
            return (await client.post("/g/" + action, headers=headers, json={})).status

        assert (await client.get("/g")).status == 200
        assert (await client.get("/g/status")).status == 401
        assert await send("join") == 401
        headers["X-CSRF-Token"] = host.invites.code("living-room")
        assert await send("join") == 200
        for path in [
            "/api/status",
            "/api/config",
            "/api/people",
            "/api/history",
            "/api/outputs/living-room/invite",
        ]:
            assert (await client.get(path)).status == 401
        assert await send("next") == 403
        data = await (await client.get("/g/status")).json()
        assert data["room"] == "Living Room" and data["current"] == str(CURRENT)
        assert "outputs" not in data and "receiver" not in data
        headers["X-CSRF-Token"] = data["csrf"]
        assert await send("stop") == 403
        assert await send("autocast_enable") == 403
        assert await send("pause") == 200
        assert await send("heart?id=" + str(CURRENT)) == 200
        assert (await (await client.get("/g/status")).json())["count"] == 1
        assert (await client.get(f"/g/info?id={CURRENT}")).status == 403
        assert (await client.get(f"/g/photo?id={PHOTO}")).status == 403
        assert (await client.get(f"/g/page?album={CURRENT}")).status == 403
        assert await send("select?album=" + str(CURRENT)) == 403
        assert await send("select?album=" + str(ALBUM)) == 200
        assert (await client.get(f"/g/page?album={ALBUM}")).status == 200
        assert (await client.get(f"/g/photo?id={PHOTO}")).content_type == "image/jpeg"
        assert await send("show?id=" + str(PHOTO)) == 200
        assert host.seek_calls[-1][:2] == ("approved", str(PHOTO))
        host.settings.update(guest_controls=False, guest_history=False, guest_details=True)
        assert (await (await client.get("/g/status")).json())["history"] == []
        assert (await client.get(f"/g/info?id={CURRENT}")).status == 200
        assert await send("next") == 403
        assert await send("show?id=" + str(PHOTO)) == 403
        host.invites = Invites("http://localhost:9905/g")
        assert (await client.get("/g/status")).status == 401


def test_room_codes_rotate_and_expire(monkeypatch: Any) -> None:
    invites = Invites("http://localhost/g")
    now = 0
    monkeypatch.setattr("cast_immich.invites.time.monotonic", lambda: now)
    first = invites.code("hall")
    assert invites.url("hall").endswith("#join=" + first)
    assert invites.code("kitchen") != first
    now = 1900
    second = invites.code("hall")
    assert second != first and invites.resolve(first) == "hall"
    now = 3601
    assert invites.resolve(first) is None and invites.resolve(second) == "hall"
