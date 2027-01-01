import base64
import json
import os
import tempfile

from fastapi import FastAPI, Request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
app = FastAPI()

import cv2
import numpy as np

def _decode_image(encoded):
    raw = base64.b64decode(encoded, validate=True)
    image = cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)
    if image is None or min(image.shape[:2]) < 160:
        raise ValueError("Place your face fully inside the camera outline.")
    return image

def _detector():
    model = os.path.join(ROOT, "face-models", "yunet.onnx")
    return cv2.FaceDetectorYN.create(model, "", (320, 320), score_threshold=0.65)

def _recognizer():
    model = os.path.join(ROOT, "face-models", "sface.onnx")
    return cv2.FaceRecognizerSF.create(model, "")

def _measure(image, detector, recognizer):
    height, width = image.shape[:2]
    if max(width, height) > 1024:
        scale = 1024 / max(width, height)
        image = cv2.resize(image, (round(width * scale), round(height * scale)), interpolation=cv2.INTER_AREA)
    detector.setInputSize((image.shape[1], image.shape[0]))
    _, faces = detector.detect(image)
    if faces is None or len(faces) != 1:
        raise ValueError("Place exactly one clear face inside the outline.")
    face = faces[0]
    if float(face[-1]) < 0.78:
        raise ValueError("Face not clear enough. Face the camera in good light.")
    eye_distance = abs(float(face[6] - face[4]))
    if eye_distance < 18:
        raise ValueError("Move closer and show your whole face.")
    yaw = (float(face[8]) - float((face[4] + face[6]) / 2)) / eye_distance
    feature = recognizer.feature(recognizer.alignCrop(image, face))
    return yaw, feature

@app.post("/verify")
async def verify(request: Request):
    try:
        payload = await request.json()
        mode = payload.get("mode")
        detector = _detector()
        if mode == "pose":
            image = _decode_image(payload["frame"])
            height, width = image.shape[:2]
            if max(width, height) > 1024:
                scale = 1024 / max(width, height)
                image = cv2.resize(image, (round(width * scale), round(height * scale)), interpolation=cv2.INTER_AREA)
            detector.setInputSize((image.shape[1], image.shape[0]))
            _, faces = detector.detect(image)
            if faces is None or len(faces) != 1:
                raise ValueError("Place exactly one clear face inside the outline.")
            face = faces[0]
            if float(face[-1]) < 0.78:
                raise ValueError("Face not clear enough. Face the camera in good light.")
            eye_distance = abs(float(face[6] - face[4]))
            if eye_distance < 18:
                raise ValueError("Move closer and show your whole face.")
            yaw = (float(face[8]) - float((face[4] + face[6]) / 2)) / eye_distance
            return {"yaw": round(yaw, 4)}

        frames = payload.get("frames", [])
        if payload.get("steps") != ["center", "center", "center"] or len(frames) != 3:
            raise ValueError("Start a new live camera challenge.")
        recognizer = _recognizer()
        photo_path = payload.get("recordPhoto", "")
        photo_data = payload.pop("recordPhotoBase64", "")
        if photo_data:
            fd, photo_path = tempfile.mkstemp(suffix=".jpg")
            try:
                os.write(fd, base64.b64decode(photo_data))
            finally:
                os.close(fd)
        reference_image = cv2.imread(photo_path)
        if reference_image is None:
            raise ValueError("There is no enrolled face photo on this record.")
        reference_yaw, reference_feature = _measure(reference_image, detector, recognizer)
        measured = [_measure(_decode_image(frame), detector, recognizer) for frame in frames]
        if any(abs(yaw) > 0.19 for yaw, _ in measured):
            raise ValueError("Keep your face straight toward the camera for all three frames.")
        if recognizer.match(reference_feature, measured[0][1], cv2.FaceRecognizerSF_FR_COSINE) < 0.50:
            raise ValueError("Your face did not match the enrolled photo. Try again.")
        for _, feature in measured[1:]:
            if recognizer.match(reference_feature, feature, cv2.FaceRecognizerSF_FR_COSINE) < 0.38 or recognizer.match(measured[0][1], feature, cv2.FaceRecognizerSF_FR_COSINE) < 0.40:
                raise ValueError("The same face must appear in every front-facing frame. Try again.")
        return {"match": True, "reason": ""}
    except Exception as error:
        return {"match": False, "reason": str(error)}
