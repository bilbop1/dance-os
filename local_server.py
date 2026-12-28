"""Serve one studio on a system-assigned loopback port."""
import re
import socket
import uvicorn
from fastapi import HTTPException
from fastapi.responses import Response


MAX_VIDEO_BYTES = 512 * 1024 * 1024
CHUNK = 1024 * 1024


def copy_video(source, output):
    remaining = MAX_VIDEO_BYTES
    while block := source.read(min(CHUNK, remaining + 1)):
        remaining -= len(block)
        if remaining < 0:
            raise HTTPException(413, "Video exceeds 512 MiB")
        output.write(block)


class BodyLimit:
    """Count raw bytes before form parsing, including chunked requests."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = scope["headers"]
        types = [v.split(b";", 1)[0].strip().lower() for k, v in headers if k.lower() == b"content-type"]
        upload = (
            scope["method"] == "POST"
            and types == [b"multipart/form-data"]
            and re.fullmatch(r"/api/(?:ingest/upload|dances/[a-z0-9_]{1,64}/takes)", scope["path"])
        )
        remaining = MAX_VIDEO_BYTES + CHUNK if upload else 9 * CHUNK
        declared = None
        for name, value in headers:
            if name.lower() != b"content-length":
                continue
            if not value.isdigit():
                return await Response(status_code=400)(scope, receive, send)
            digits = value.lstrip(b"0") or b"0"
            if len(digits) > 10 or int(digits) > remaining:
                return await Response(status_code=413)(scope, receive, send)
            if declared is not None and declared != int(digits):
                return await Response(status_code=400)(scope, receive, send)
            declared = int(digits)

        async def bounded_receive():
            nonlocal remaining
            message = await receive()
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                raise HTTPException(413, "Request too large")
            return message

        await self.app(scope, bounded_receive, send)


def local_only(app):
    app.add_middleware(BodyLimit)

    @app.middleware("http")
    async def check_request(request, call_next):
        host = request.headers.get("host", "")
        address = request.scope.get("server")
        origin = request.headers.get("origin")
        if not address or host != f"127.0.0.1:{address[1]}":
            return Response(status_code=403)
        if origin and origin != f"http://{host}":
            return Response(status_code=403)
        if request.headers.get("sec-fetch-site", "none") not in ("none", "same-origin"):
            return Response(status_code=403)
        response = await call_next(request)
        response.headers.update({
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        })
        return response


def serve(app):
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        print(f"http://127.0.0.1:{sock.getsockname()[1]}", flush=True)
        uvicorn.Server(uvicorn.Config(app, access_log=False)).run(sockets=[sock])
