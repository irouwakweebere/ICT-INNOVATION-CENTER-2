import base64
import json
import os
import subprocess
import sys
import tempfile

from fastapi import FastAPI, Request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "verify-liveness.py")
app = FastAPI()

@app.post("/verify")
async def verify(request: Request):
    try:
        payload = await request.json()
        photo = payload.pop("recordPhotoBase64", "")
        photo_path = ""
        if photo:
            fd, photo_path = tempfile.mkstemp(suffix=".jpg")
            try:
                os.write(fd, base64.b64decode(photo))
            finally:
                os.close(fd)
            payload["recordPhoto"] = photo_path
        else:
            payload["recordPhoto"] = ""

        try:
            result = subprocess.run(
                [sys.executable, SCRIPT],
                input=json.dumps(payload),
                text=True,
                capture_output=True,
                timeout=20,
                cwd=ROOT,
            )
            output = result.stdout.strip()
            return json.loads(output) if output else {"match": False, "reason": "Camera checking is unavailable."}
        finally:
            if photo_path:
                try:
                    os.unlink(photo_path)
                except OSError:
                    pass
    except Exception as error:
        return {"match": False, "reason": str(error)}
