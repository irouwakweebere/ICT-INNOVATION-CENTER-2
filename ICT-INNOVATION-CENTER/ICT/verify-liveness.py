#!/usr/bin/env python3
"""Server-side 3-frame front-view check + one-to-one face comparison.

Frames are sent over stdin, processed in memory and never written to disk.
This is NOT liveness, presentation-attack, or replay/deepfake detection. A
photo, virtual camera, or prepared video may fool it.
"""
import base64
import json
import os
import sys

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.abspath(__file__))
MAX_FRAME_BYTES = 650_000


def fail(message):
    print(json.dumps({"match": False, "reason": message}))
    return 0


def image_from_base64(encoded):
    if not isinstance(encoded, str) or len(encoded) > MAX_FRAME_BYTES * 4 // 3 + 4:
        raise ValueError("Camera frame is too large. Try again in good light.")
    raw = base64.b64decode(encoded, validate=True)
    if not raw or len(raw) > MAX_FRAME_BYTES:
        raise ValueError("Camera frame is invalid or too large.")
    return cv2.imdecode(np.frombuffer(raw, dtype=np.uint8), cv2.IMREAD_COLOR)


def detect_yaw(image, detector):
    if image is None or min(image.shape[:2]) < 160:
        raise ValueError("Place your face fully inside the camera outline.")
    height, width = image.shape[:2]
    if height * width > 5_000_000:
        raise ValueError("Camera frame is too large.")
    if max(width, height) > 1024:
        scale = 1024 / max(width, height)
        width, height = round(width * scale), round(height * scale)
        image = cv2.resize(image, (width, height), interpolation=cv2.INTER_AREA)
    detector.setInputSize((width, height))
    _, faces = detector.detect(image)
    if faces is None or len(faces) != 1:
        raise ValueError("Place exactly one clear face inside the outline.")
    face = faces[0]
    if float(face[-1]) < 0.78:
        raise ValueError("Face not clear enough. Face the camera in good light.")
    # YuNet landmarks: eye x-coordinates at 4 and 6, nose x at 8.
    eye_distance = abs(float(face[6] - face[4]))
    if eye_distance < 18:
        raise ValueError("Move closer and show your whole face.")
    yaw = (float(face[8]) - float((face[4] + face[6]) / 2)) / eye_distance
    return image, face, yaw


def measure(image, detector, recognizer):
    image, face, yaw = detect_yaw(image, detector)
    feature = recognizer.feature(recognizer.alignCrop(image, face))
    return yaw, feature


def main():
    try:
        data = json.load(sys.stdin)
        if data.get("mode") == "pose":
            detector = cv2.FaceDetectorYN.create(os.path.join(ROOT, "face-models/yunet.onnx"), "", (320, 320), score_threshold=0.65)
            _, _, yaw = detect_yaw(image_from_base64(data["frame"]), detector)
            print(json.dumps({"yaw": round(yaw, 4)}))
            return 0
        sequence = data["steps"]
        frames = data["frames"]
        if sequence != ["center", "center", "center"] or len(frames) != 3:
            return fail("Start a new live camera challenge.")
        source = data["recordPhoto"]
        if not os.path.isfile(source):
            return fail("There is no enrolled face photo on this record.")
        detector = cv2.FaceDetectorYN.create(os.path.join(ROOT, "face-models/yunet.onnx"), "", (320, 320), score_threshold=0.65)
        recognizer = cv2.FaceRecognizerSF.create(os.path.join(ROOT, "face-models/sface.onnx"), "")
        _, reference_feature = measure(cv2.imread(source), detector, recognizer)
        measured = [measure(image_from_base64(frame), detector, recognizer) for frame in frames]
        front_yaw, front_feature = measured[0]
        if any(abs(yaw) > 0.19 for yaw, _ in measured):
            return fail("Keep your face straight toward the camera for all three frames.")
        if recognizer.match(reference_feature, front_feature, cv2.FaceRecognizerSF_FR_COSINE) < 0.50:
            return fail("Your face did not match the enrolled photo. Try again.")
        for _, feature in measured[1:]:
            if recognizer.match(reference_feature, feature, cv2.FaceRecognizerSF_FR_COSINE) < 0.38 or recognizer.match(front_feature, feature, cv2.FaceRecognizerSF_FR_COSINE) < 0.40:
                return fail("The same face must appear in every front-facing frame. Try again.")
        print(json.dumps({"match": True, "reason": ""}))
    except (KeyError, ValueError, TypeError) as error:
        return fail(str(error))
    except Exception:
        return fail("The camera challenge could not be checked. Try again.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
