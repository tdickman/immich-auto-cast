from urllib.parse import urlencode


class Invites:
    """Stable guest links for the devices in a service graph."""

    def __init__(self, address: str) -> None:
        self.address = address

    def url(self, room: str) -> str:
        return f"{self.address}?{urlencode({'room': room})}"
