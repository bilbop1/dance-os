import subprocess
import local_server
import pytest
from danceos import server
from fastapi.testclient import TestClient
from danceos.server import app
from danceos.pose_extract import transcode_web_proxy
from danceos.audio_beats import probe_media


def test_local_service():
    with TestClient(app, base_url="http://127.0.0.1:8000") as client:
        assert client.get("/").status_code == 200
        assert client.get("/api/health").json()["ok"]
        assert client.get("/static/js/app.js").status_code == 200


def test_fast_seek(tmp_path):
    src = tmp_path / "pattern.mp4"
    dst = tmp_path / "proxy.mp4"
    ffmpeg = ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i"]
    subprocess.run(ffmpeg + ["testsrc2=size=160x120:rate=60", "-t", "1", "-c:v", "libx264", str(src)], check=True)
    transcode_web_proxy(src, dst, tmp_path / "poster.jpg")
    assert probe_media(dst)["fps"] == 60
    frames = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v",
        "-show_entries", "frame=key_frame", "-of", "csv=p=0", str(dst)], text=True)
    flags = [x[0] for x in frames.splitlines() if x]
    assert len(flags) == 60 and flags[::10] == ["1"] * 6


def test_validation_and_cleanup(tmp_path, monkeypatch):
    monkeypatch.setattr(server, "REFERENCES_DIR", tmp_path)
    with TestClient(app, base_url="http://127.0.0.1:8000") as client:
        def send(data):
            return client.post("/api/ingest/upload", files={"file": ("studio.mp4", data)})

        assert send(b"not video").status_code == 415
        assert send(b"0000ftyp").status_code == 415
        with monkeypatch.context() as patch:
            patch.setattr(local_server, "MAX_VIDEO_BYTES", 3)
            assert send(b"1234").status_code == 413
        assert not list(tmp_path.iterdir())
        assert client.patch("/api/dances/missing/takes/first", json={}).status_code == 404
        assert client.post("/api/pose/detect", json={"image_b64": "invalid"}).status_code == 400
        assert client.post("/api/pose/detect", json={"image_b64": "YQ=="}).status_code == 400
        assert client.post("/api/pose/detect", json={"image_b64": "x" * (4 * 1024 * 1024 + 1)}).status_code == 422

        def cancelled(*args, **kwargs):
            raise RuntimeError("cancelled")

        monkeypatch.setattr(server, "ingest_video", cancelled)
        data = subprocess.check_output([
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=10",
            "-t", "1", "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
        ], timeout=20)
        with pytest.raises(RuntimeError, match="cancelled"):
            send(data)
        assert not list(tmp_path.iterdir())


def test_upload_budget_and_length_headers():
    import asyncio

    async def accept(scope, receive, send):
        await send({"type": "http.response.start", "status": 204})

    def status(path, sizes, method="POST", media=b"multipart/form-data; boundary=sample"):
        headers = [(b"content-type", media)] + [(b"content-length", value) for value in sizes]
        scope = dict(type="http", path=path, method=method, headers=headers)
        responses = []

        async def send(message):
            if message["type"] == "http.response.start":
                responses.append(message["status"])

        asyncio.run(local_server.BodyLimit(accept)(scope, None, send))
        return responses[0]

    routes = ["/api/dances/practice/takes", "/api/ingest/upload"]
    for route in routes:
        assert status(route, [b"12000000"]) == 204
        assert status(route, [b"12000000"], "PATCH") == 413
        assert status(route, [b"12000000"], media=b"application/json") == 413
        assert status(route, [b"600000000"]) == 413
    assert status("/api/health", [b"12000000"]) == 413
    assert status(routes[0], [b"5", b"5"]) == 204
    for sizes in ([b" 5"], [b"5 "], [b"5", b"6"], [b""], [b"five", b"5"]):
        assert status(routes[0], sizes) == 400


def test_failed_import_discards_work_in_progress(tmp_path, monkeypatch):
    from danceos import ingest

    library = tmp_path / "library"
    library.mkdir()
    source = tmp_path / "reference.mp4"
    source.touch()
    monkeypatch.setattr(ingest, "DANCES_DIR", library)
    monkeypatch.setattr(ingest, "probe_media", lambda path: {})

    def interrupted(source, output, use_lite):
        (output / "unfinished").touch()
        raise RuntimeError("interrupted")

    monkeypatch.setattr(ingest, "extract_pose_timeline", interrupted)
    with pytest.raises(RuntimeError, match="interrupted"):
        ingest.ingest_video(source)
    assert not list(library.iterdir())
    assert set(tmp_path.iterdir()) == {library, source}
    with pytest.raises(ValueError):
        ingest.save_dance_manifest({"dance_id": "invalid id"})


def test_probe_timeout_is_sanitized(monkeypatch):
    def expired(cmd, **kwargs):
        assert cmd[1:3] == ["-protocol_whitelist", "file"]
        assert 0 < kwargs["timeout"] <= 60
        raise subprocess.TimeoutExpired(cmd, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", expired)
    with pytest.raises(RuntimeError, match="^Media processing timed out$"):
        probe_media("sample.mp4")
