import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
dotenv.config();

const rawUrl = process.env.SUPABASE_URL || "";
const supabaseUrl = rawUrl.replace(/\/rest\/v1\/?$/, "").replace(/\/+$/, "");
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

export const STORAGE_BUCKET_COVERS = process.env.STORAGE_BUCKET_COVERS || "covers";
export const STORAGE_BUCKET_PDFS = process.env.STORAGE_BUCKET_PDFS || "comics-pdf";

export const supabase = createClient(supabaseUrl, supabaseServiceKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
});

export function getCoverUrl(coverKey: string | null): string | null {
  if (!coverKey) return null;
  const { data } = supabase.storage.from(STORAGE_BUCKET_COVERS).getPublicUrl(coverKey);
  return data.publicUrl;
}
