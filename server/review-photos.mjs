import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import multer from "multer";
import sharp from "sharp";

// Customer review photos.
//
// Stored in data/review-photos — deliberately NOT under public/ (which
// express.static serves to everyone): a photo must stay private until the
// admin publishes its review. Photos are served only through
// GET /api/reviews/photos/:file (app.mjs), which checks the review's status.
//
// Every upload is validated three ways and then re-encoded:
//   1. the client-declared type must be JPEG / PNG / WEBP (multer fileFilter),
//   2. the file's real bytes must match one of those formats' signatures
//      (the declared type alone can be faked),
//   3. it must actually decode as an image (sharp),
// then it is saved as a fresh JPEG (max 1600 px). Re-encoding strips all
// metadata (EXIF, including the phone's GPS location) and anything hidden in
// the original file.

export const reviewPhotosDir = path.join(process.cwd(), "data", "review-photos");
fs.mkdirSync(reviewPhotosDir, { recursive: true });

export const MAX_REVIEW_PHOTOS = 4;
export const MAX_REVIEW_PHOTO_BYTES = 8 * 1024 * 1024; // 8 MB each
const MAX_SIDE = 1600;
const ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);
const FILE_NAME = /^[0-9a-f-]{36}\.jpg$/;

const SIGNATURES = [
  [0, [0xff, 0xd8, 0xff]], // JPEG
  [0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]], // PNG
];
function realImageType(buf) {
  if (SIGNATURES.some(([off, sig]) => sig.every((b, i) => buf[off + i] === b))) return true;
  // WEBP: "RIFF" .... "WEBP"
  return buf.length > 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP";
}

const parser = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_REVIEW_PHOTO_BYTES, files: MAX_REVIEW_PHOTOS, fields: 10, fieldSize: 16 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED.has(file.mimetype)) {
      cb(Object.assign(new Error("Photos must be JPEG, PNG or WEBP images."), { status: 400 }));
      return;
    }
    cb(null, true);
  },
}).array("photos", MAX_REVIEW_PHOTOS);

// Express middleware-style wrapper: parses multipart review submissions
// (JSON submissions pass straight through) and turns upload errors into
// friendly 400 responses.
export function parseReviewPhotos(req, res, next) {
  parser(req, res, (err) => {
    if (!err) return next();
    let message = err.status === 400 ? err.message : "The photos could not be uploaded.";
    if (err.code === "LIMIT_FILE_SIZE") message = "Each photo must be 8 MB or smaller.";
    if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") message = `You can attach up to ${MAX_REVIEW_PHOTOS} photos.`;
    res.status(400).json({ error: message });
  });
}

// Validates and stores uploaded files. Returns { photos } or { error }.
// Nothing is kept on disk when any photo is rejected.
export async function saveReviewPhotos(files = []) {
  const saved = [];
  try {
    for (const file of files) {
      if (!ALLOWED.has(file.mimetype) || !realImageType(file.buffer)) {
        throw Object.assign(new Error("Photos must be JPEG, PNG or WEBP images."), { userFacing: true });
      }
      let output;
      try {
        output = await sharp(file.buffer, { failOn: "error", limitInputPixels: 50_000_000 })
          .rotate() // apply the camera's orientation before metadata is dropped
          .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 85, mozjpeg: true })
          .toBuffer({ resolveWithObject: true });
      } catch {
        throw Object.assign(new Error("One of the photos could not be read. Please choose another image."), { userFacing: true });
      }
      const name = `${randomUUID()}.jpg`;
      await fs.promises.writeFile(path.join(reviewPhotosDir, name), output.data);
      saved.push({ file: name, width: output.info.width, height: output.info.height });
    }
    return { photos: saved };
  } catch (error) {
    await deleteReviewPhotos(saved.map((p) => p.file));
    if (error.userFacing) return { error: error.message };
    throw error;
  }
}

export async function deleteReviewPhotos(names = []) {
  await Promise.all(names.filter((n) => FILE_NAME.test(n)).map((n) =>
    fs.promises.unlink(path.join(reviewPhotosDir, n)).catch(() => {})));
}

export const isReviewPhotoName = (name) => FILE_NAME.test(String(name || ""));
export const reviewPhotoPath = (name) => path.join(reviewPhotosDir, path.basename(name));
