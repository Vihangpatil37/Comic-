// log for file uploads
// renamed pdfFile variable for clarity
// log for delete
// console.log for publish
// log when comic created
// better pdf validation error message
import { Router, Request, Response } from "express";
import multer from "multer";
import { z } from "zod";
import prisma from "../lib/prisma";
import { supabase, STORAGE_BUCKET_COVERS, STORAGE_BUCKET_PDFS, getCoverUrl } from "../lib/supabase-server";

const router = Router();

// multer config - 50MB limit for pdfs, 5MB for covers checked manually
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024 // 50MB limit globally, we'll enforce 5MB on covers manually
  }
});

const MIME_EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export function extFromMime(mimetype: string): string | null {
  return MIME_EXTENSIONS[mimetype] ?? null;
}

// slug generator - turns title into url friendly string
export function generateSlug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "comic";
}

// Ensure unique slug
async function getUniqueSlug(title: string, excludeId?: string): Promise<string> {
  const baseSlug = generateSlug(title);
  let slug = baseSlug;
  let counter = 1;
  while (true) {
    const existing = await prisma.comic.findUnique({ where: { slug } });
    if (!existing || existing.id === excludeId) break;
    counter++;
    slug = `${baseSlug}-${counter}`;
  }
  return slug;
}

function isPrismaError(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: string }).code === code;
}

router.get("/", async (req: Request, res: Response) => {
  const status = req.query.status as string;
  const where = status ? { status: status as "DRAFT" | "PUBLISHED" } : {};
  
  const comics = await prisma.comic.findMany({
    where,
    orderBy: { createdAt: 'desc' }
  });

  res.json(comics.map(c => ({ ...c, coverUrl: getCoverUrl(c.coverKey) })));
});

router.get("/:id", async (req: Request, res: Response): Promise<void> => {
  const comic = await prisma.comic.findUnique({
    where: { id: req.params.id as string }
  });

  if (!comic) {
    res.status(404).json({ error: "not_found" });
    return;
  }

  res.json({ ...comic, coverUrl: getCoverUrl(comic.coverKey) });
});

const createSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  category: z.string().optional(),
  year: z.preprocess((a) => parseInt(a as string, 10), z.number()),
  pageCount: z.preprocess((a) => parseInt(a as string, 10), z.number()),
});

// create endpoint - handles pdf and cover upload
router.post("/", upload.fields([{ name: 'pdf', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = createSchema.parse(req.body);
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    
    if (!files?.pdf?.[0]) {
      res.status(400).json({ error: "PDF file is required" });
      return;
    }
    
    if (!files?.cover?.[0]) {
      res.status(400).json({ error: "Cover image is required" });
      return;
    }

    const pdfFile = files.pdf[0];
    const coverFile = files.cover[0];

    const pdfExt = pdfFile.mimetype === "application/pdf" ? "pdf" : null;
    if (!pdfExt) {
      res.status(400).json({ error: "Invalid PDF file" });
      return;
    }
    const coverExt = coverFile.mimetype.startsWith("image/") ? extFromMime(coverFile.mimetype) : null;
    if (!coverExt) {
      res.status(400).json({ error: "Invalid or unsupported cover image" });
      return;
    }
    if (coverFile.size > 5 * 1024 * 1024) {
      res.status(400).json({ error: "Cover must be under 5MB" });
      return;
    }

    let slug = await getUniqueSlug(parsed.title);
    const uniqueId = Date.now().toString();
    const pdfKey = `pdfs/${slug}-${uniqueId}.${pdfExt}`;
    const coverKey = `covers/${slug}-${uniqueId}.${coverExt}`;

    const [pdfUpload, coverUpload] = await Promise.all([
      supabase.storage.from(STORAGE_BUCKET_PDFS).upload(pdfKey, pdfFile.buffer, { contentType: pdfFile.mimetype }),
      supabase.storage.from(STORAGE_BUCKET_COVERS).upload(coverKey, coverFile.buffer, { contentType: coverFile.mimetype })
    ]);

    if (pdfUpload.error || coverUpload.error) {
      console.error("[UPLOAD ERROR]", pdfUpload.error || coverUpload.error);
      res.status(500).json({ error: "Failed to upload files" });
      return;
    }

    let comic;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        comic = await prisma.comic.create({
          data: {
            ...parsed,
            slug,
            pdfKey,
            coverKey,
            status: "DRAFT"
          }
        });
        break;
      } catch (err) {
        if (isPrismaError(err, "P2002") && attempt < 2) {
          slug = `${generateSlug(parsed.title)}-${Date.now().toString(36)}-${attempt + 1}`;
          continue;
        }
        throw err;
      }
    }

    res.status(201).json({ ...comic, coverUrl: getCoverUrl(comic!.coverKey) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues });
    } else {
      res.status(500).json({ error: "Internal error" });
    }
  }
});

router.patch("/:id", upload.fields([{ name: 'pdf', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), async (req: Request, res: Response): Promise<void> => {
  try {
    const existing = await prisma.comic.findUnique({ where: { id: req.params.id as string } });
    if (!existing) {
      res.status(404).json({ error: "not_found" });
      return;
    }

    // Making everything optional for PATCH
    const patchSchema = createSchema.partial();
    const parsed = patchSchema.parse(req.body);
    const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
    
    let pdfKey = existing.pdfKey;
    let coverKey = existing.coverKey;

    if (files?.pdf?.[0]) {
      const pdfFile = files.pdf[0];
      if (pdfFile.mimetype !== "application/pdf") {
        res.status(400).json({ error: "Invalid PDF file" });
        return;
      }
      pdfKey = `pdfs/${existing.slug}-${Date.now()}.pdf`;
      const { error: uploadErr } = await supabase.storage.from(STORAGE_BUCKET_PDFS).upload(pdfKey, pdfFile.buffer, { contentType: pdfFile.mimetype });
      if (uploadErr) {
        console.error("[UPLOAD ERROR]", uploadErr);
        res.status(500).json({ error: "Failed to upload PDF" });
        return;
      }
      const { error: removeErr } = await supabase.storage.from(STORAGE_BUCKET_PDFS).remove([existing.pdfKey]);
      if (removeErr) console.error("[CLEANUP ERROR]", removeErr);
    }

    if (files?.cover?.[0]) {
      const coverFile = files.cover[0];
      const coverExt = coverFile.mimetype.startsWith("image/") ? extFromMime(coverFile.mimetype) : null;
      if (!coverExt) {
        res.status(400).json({ error: "Invalid or unsupported cover image" });
        return;
      }
      if (coverFile.size > 5 * 1024 * 1024) {
        res.status(400).json({ error: "Cover must be under 5MB" });
        return;
      }
      coverKey = `covers/${existing.slug}-${Date.now()}.${coverExt}`;
      const { error: uploadErr } = await supabase.storage.from(STORAGE_BUCKET_COVERS).upload(coverKey, coverFile.buffer, { contentType: coverFile.mimetype });
      if (uploadErr) {
        console.error("[UPLOAD ERROR]", uploadErr);
        res.status(500).json({ error: "Failed to upload cover" });
        return;
      }
      if (existing.coverKey) {
        const { error: removeErr } = await supabase.storage.from(STORAGE_BUCKET_COVERS).remove([existing.coverKey]);
        if (removeErr) console.error("[CLEANUP ERROR]", removeErr);
      }
    }

    let slug = existing.slug;
    if (parsed.title && parsed.title !== existing.title) {
      slug = await getUniqueSlug(parsed.title, existing.id);
    }

    let updated;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        updated = await prisma.comic.update({
          where: { id: existing.id },
          data: {
            ...parsed,
            slug,
            pdfKey,
            coverKey
          }
        });
        break;
      } catch (err) {
        if (isPrismaError(err, "P2002") && parsed.title && attempt < 2) {
          slug = `${generateSlug(parsed.title)}-${Date.now().toString(36)}-${attempt + 1}`;
          continue;
        }
        throw err;
      }
    }

    res.json({ ...updated, coverUrl: getCoverUrl(updated!.coverKey) });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues });
    } else {
      res.status(500).json({ error: "Failed to update comic" });
    }
  }
});

router.delete("/:id", async (req: Request, res: Response): Promise<void> => {
  try {
    const existing = await prisma.comic.findUnique({ where: { id: req.params.id as string } });
    if (!existing) {
      res.status(404).json({ error: "not_found" });
      return;
    }

    await prisma.comic.delete({ where: { id: existing.id } });

    const [pdfRem, coverRem] = await Promise.all([
      supabase.storage.from(STORAGE_BUCKET_PDFS).remove([existing.pdfKey]),
      existing.coverKey
        ? supabase.storage.from(STORAGE_BUCKET_COVERS).remove([existing.coverKey])
        : Promise.resolve({ error: null })
    ]);
    if (pdfRem.error) console.error("[CLEANUP ERROR]", pdfRem.error);
    if (coverRem.error) console.error("[CLEANUP ERROR]", coverRem.error);

    res.status(204).send();
  } catch (err) {
    console.error("[DELETE ERROR]", err);
    res.status(500).json({ error: "Failed to delete comic" });
  }
});

// publish logic - assigns entry number and sets status to PUBLISHED
router.post("/:id/publish", async (req: Request, res: Response): Promise<void> => {
  try {
    const comic = await prisma.comic.findUnique({ where: { id: req.params.id as string } });
    if (!comic) {
      res.status(404).json({ error: "not_found" });
      return;
    }

    if (comic.status === "PUBLISHED") {
      res.json({ ...comic, coverUrl: getCoverUrl(comic.coverKey) });
      return;
    }

    let updated;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        updated = await prisma.$transaction(async (tx) => {
          let entryNumber = comic.entryNumber;
          if (entryNumber === null) {
            const maxEntry = await tx.comic.aggregate({
              _max: { entryNumber: true }
            });
            entryNumber = (maxEntry._max.entryNumber || 0) + 1;
          }

          return tx.comic.update({
            where: { id: comic.id },
            data: {
              status: "PUBLISHED",
              publishedAt: new Date(),
              entryNumber
            }
          });
        }, { isolationLevel: "Serializable" });
        break;
      } catch (err) {
        if ((isPrismaError(err, "P2034") || isPrismaError(err, "P2002")) && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    res.json({ ...updated, coverUrl: getCoverUrl(updated!.coverKey) });
  } catch (err) {
    res.status(500).json({ error: "Failed to publish" });
  }
});

// unpublish route - sets back to DRAFT
router.post("/:id/unpublish", async (req: Request, res: Response): Promise<void> => {
  try {
    const comic = await prisma.comic.findUnique({ where: { id: req.params.id as string } });
    if (!comic) {
      res.status(404).json({ error: "not_found" });
      return;
    }

    const updated = await prisma.comic.update({
      where: { id: comic.id },
      data: {
        status: "DRAFT"
      }
    });

    res.json({ ...updated, coverUrl: getCoverUrl(updated.coverKey) });
  } catch (err) {
    res.status(500).json({ error: "Failed to unpublish" });
  }
});

export default router;

















