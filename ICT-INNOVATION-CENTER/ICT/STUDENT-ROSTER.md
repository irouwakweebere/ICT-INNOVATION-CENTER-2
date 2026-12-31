# Portal test roster and face check

## What is installed

- `test-roster/students.json`: **25,000 entirely synthetic** student records. None is a verified UNN student. Every dummy has a non-deliverable `@students.invalid` email and a generic SVG avatar, not a person's photograph. They can look up their details, but **cannot request registration, sign in, pass the face check or submit a complaint**.
- `test-roster/programmes.json`: 80 undergraduate degree programmes mapped to 17 faculties. Year lengths are 4, 5 or 6; Architecture, Medicine and Surgery, Dentistry and Veterinary Medicine run to 600; engineering, Agriculture and Pharmacy generally run to 500. The generator treats **2025/26 as 100 level**, so 2024/25 = 200 and so on, limited by each programme's length. A six-digit suffix in `2025/200000` style is synthetic, not a university-issued number.
- UNN lists both *undergraduate programmes* and specialist/clinical/postgraduate-only *departments*. The test roster includes undergraduate programmes, not specialist units as fictitious 100-level enrolments. Some newer programmes lack a published duration in the general UNN duration table; for those the catalogue uses the faculty's typical UTME duration. **Confirm these before using real academic data.**
- The old Google Form file (`data/students.json`) and the importer are **not used by the running portal**. The active path is `STUDENT_RECORDS_FILE="test-roster/students.json"` in `.env`; the bundled file is also the default when that key is unset. A broken configured file stops startup rather than falling back to old sample addresses.

Sources: [UNN departments](https://www.unn.edu.ng/departments/) and [UNN degree durations](https://www.unn.edu.ng/academics/admission-2/under-graduate/duration-of-degree-programmes/). Catalogue source URLs and caveats are also embedded in `test-roster/programmes.json`.

## Run

```bash
cd ICT
python3 -m pip install -r requirements-face.txt
node test-roster/generate.js     # optional: regenerate the same 25,000 records
node server.js                   # website at http://localhost:3000
# in another terminal: node ict-cms/server.js   # CMS at http://localhost:4000
```

`face-models/yunet.onnx` and `face-models/sface.onnx` ship with the app; no cloud face API is called. The site also needs its existing `.env` database/mail settings for other features. For local testing, leave Google keys blank if you have no OAuth client. When they are configured, the **same @unn.edu.ng Google account in the verified record** must be signed in before face checking and submitting. Without Google keys, the manual registration-number/name step remains visible, but the server **still requires a successful face check** to file a complaint. Production should use HTTPS and a long random `INTERNAL_BRIDGE_TOKEN` for signing proof cookies.

## Add your one real record and your picture

1. Copy `test-roster/my-student.example.json` to **`data/portal/my-student.json`**. This folder is git-ignored; **never commit your personal record or photo**.
2. Fill in your real full name, registration number, current level, department, faculty and your **actual @unn.edu.ng address**. Keep the JSON keys as in the example. For face verification, place a clear front-facing JPG at `data/portal/my-student-photo.jpg` and set `photo` to that relative path (PNG also works). The photograph is **not served as a public static file**; only a generic placeholder appears on the public lookup card. Without a photo, lookup still works but face verification and complaints are blocked.
3. The website auto-loads `data/portal/my-student.json` if it exists. To use a different path, add this line to `ICT/.env` (an explicitly empty value disables auto-loading):

   ```env
   PORTAL_OWNER_RECORD_FILE="data/portal/my-student.json"
   ```

4. Restart `node server.js`. It loads your real record **in place of one dummy**, so the active roster remains **25,000 total**. If your number collides with a dummy, it replaces that dummy directly. With no owner file, all 25,000 records are dummies and nobody can submit a complaint through them. An owner record may omit `photo` for lookup only; face verification and complaints remain blocked until a private enrolled photo is added. Optional `aliases` are exact, confirmed alternate full names (for example, a changed name); they are never shown publicly.

Your private owner record is the only correct/eligible record in this test setup. A dummy email can never receive mail because `.invalid` is a reserved non-deliverable domain; the server also rejects all synthetic records before attempting face verification or ticket creation. Do not replace the `.invalid` addresses with plausible @unn.edu.ng addresses.

## Test the camera challenge

1. Visit `?page=portal` on the website. Enter **your own** registration number and full name. The site pulls level, department, faculty and email from the roster; the enrolled photo remains private.
2. If Google sign-in is configured, sign in with the **matching university Google account**. Press **Check my face** to request camera access immediately. The live camera appears inside the face card with an outline. Keep your face straight toward the camera for all three captures; YuNet landmark yaw feedback automatically captures each front-facing frame (no capture button). The server compares all three frames with the enrolled photo before issuing proof. There is a 35-second browser time limit. No file picker or stored photo can be used on the website. Camera access requires HTTPS or localhost. If an iframe policy blocks access, the card immediately says: “Open this page in a full browser tab to use your camera.” The website cannot override the parent preview’s camera policy.
3. The server issues a one-time, two-minute challenge bound to that browser and the verified student. It accepts three distinct front-facing frames, at least 850 ms apart, checks one face and forward orientation with YuNet landmarks, and compares each frame with the private enrolled photo using SFace. The frames stay briefly in memory and are discarded after the check. Only a successful server comparison sets a signed, HttpOnly, five-minute proof; the ticket endpoint checks it independently. Old proof cookies are rejected.
4. If the check expires or fails, start a new challenge. A synthetic record, non-UNN address, missing enrolment photo or different face cannot submit a complaint.

**Security limit:** the front-only face match does **not establish liveness** and is not certified presentation-attack detection. A photo, virtual camera, or prepared video may pass. Do not present this as high-assurance identity security. For production, obtain a specialist anti-spoofing solution and privacy/legal review.

The bundled AI-generated front-view fixtures exercise the three-frame match; side-facing frames, repeating one still frame, and substituting another synthetic person are rejected. These are test fixtures, not student records. A real camera test on your own device is still necessary.

## Invalid email and later real records

A record without a verified `@unn.edu.ng` address cannot file a complaint. After reg-number/name lookup, the portal shows **Request student registration**. It stores a pending registration request in `data/portal/registration-requests.ndjson` and mirrors it to the CMS Portal queue for staff review; it sends **no automatic email** and does **not** turn a dummy into a verified record. Staff must verify ID in person and add a correct university email and private enrolled photo to the authoritative roster before the student can pass Google + face checks. Closing the CMS review item by itself **does not** authorize a student.

To replace test data later, point `STUDENT_RECORDS_FILE` in `.env` to a JSON array of records with `fullName`, `registrationNumber`, `level`, `department`, `faculty`, `email`, `photo` (private relative path) and optionally `programme`, `gender`, `phone`. Remove the private test overlay when using a full real roster. Restart the website. No portal code rewrite is necessary. Never publish the roster or private photo directory as static assets.

## Model provenance

Face detector: OpenCV Zoo `face_detection_yunet_2023mar.onnx`; face recognizer: OpenCV Zoo `face_recognition_sface_2021dec.onnx`. Source: [OpenCV Zoo](https://github.com/opencv/opencv_zoo), Apache 2.0 licence copied to `face-models/LICENSE`. The model files are bundled for offline hosting.
