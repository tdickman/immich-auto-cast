import secrets
import time


class Invites:
    """Room invitations live only for the lifetime of a single service graph."""

    def __init__(self, address: str) -> None:
        self.address = address
        self._codes: dict[str, tuple[str, float]] = {}

    def code(self, room: str) -> str:
        now = time.monotonic()
        for key, (owner, expires) in list(self._codes.items()):
            if expires <= now:
                del self._codes[key]
            elif owner == room and expires - now > 1800:
                return key
        code = secrets.token_hex(6)
        self._codes[code] = (room, now + 3600)
        return code

    def url(self, room: str) -> str:
        return f"{self.address}#join={self.code(room)}"

    def resolve(self, code: str) -> str | None:
        entry = self._codes.get(code)
        return entry[0] if entry and entry[1] > time.monotonic() else None
