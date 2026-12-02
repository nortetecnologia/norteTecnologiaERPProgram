"use server";

import { markLocalDataStale, isOfflineMode } from "@/lib/offline";
import { offlineInsert, offlineUpdate, offlineDelete, offlineDeleteWhere } from "@/lib/offline-queue";

import { revalidatePath, revalidateTag } from "next/cache";
import { redirect } from "next/navigation";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAuth, requireAdmin } from "@/lib/auth";

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}


export async function deleteProduto(id: string) {
  await requireAdmin();

  if (isOfflineMode()) {
    offlineDelete("products", id);
  } else {
    const supabase = createAdminClient();
    const { error } = await supabase.from("products").delete().eq("id", id);
    if (error) return { error: error.message };
  }

  revalidatePath("/produtos");
  revalidateTag("products");
  markLocalDataStale();
  redirect("/produtos");
}

// ── Modal actions (sem redirect) ────────────────────────────────────────────

function buildProductPayload(formData: FormData, name: string): Record<string, unknown> {
  return {
    name,
    sku: (formData.get("sku") as string)?.trim() || null,
    brand: (formData.get("brand") as string)?.trim() || null,
    barcode: (formData.get("barcode") as string)?.trim() || null,
    price: parseFloat(formData.get("price") as string) || 0,
    price_max: parseFloat(formData.get("price_max") as string) || null,
    stock: parseInt(formData.get("stock") as string) || 0,
    category_id: (formData.get("category_id") as string) || null,
    subcategory_id: (formData.get("subcategory_id") as string) || null,
    description: (formData.get("description") as string)?.trim() || null,
    product_type: ((formData.get("product_type") as string) || "product") as "product" | "service",
    is_active: formData.get("is_active") !== "false",
  };
}

async function saveImages(
  supabase: ReturnType<typeof createAdminClient>,
  productId: string,
  imageUrls: (string | null)[],
  name: string
) {
  await supabase.from("product_images").delete().eq("product_id", productId);
  const inserts = imageUrls
    .map((url, i) => ({ url, position: i }))
    .filter(({ url }) => !!url);
  if (inserts.length > 0) {
    await supabase.from("product_images").insert(
      inserts.map(({ url, position }) => ({
        product_id: productId,
        url,
        alt: name,
        is_primary: position === 0,
        position,
      }))
    );
  }
}

function readImageUrls(formData: FormData): (string | null)[] {
  return [0, 1, 2].map((i) => (formData.get(`image_url_${i}`) as string)?.trim() || null);
}

export async function createProduto(formData: FormData): Promise<{ error?: string }> {
  await requireAuth();
  const name = (formData.get("name") as string)?.trim();
  if (!name) return { error: "Nome é obrigatório." };

  const imageUrls = readImageUrls(formData);
  const payload = buildProductPayload(formData, name);
  payload.slug = slugify(name) + "-" + Date.now();

  if (isOfflineMode()) {
    const productId = offlineInsert("products", payload);
    imageUrls.forEach((url, i) => {
      if (url && productId) {
        offlineInsert("product_images", {
          product_id: productId,
          url,
          alt: name,
          is_primary: i === 0,
          position: i,
        });
      }
    });
    revalidatePath("/produtos");
    revalidatePath("/pdv");
    revalidateTag("products");
    markLocalDataStale();
    return {};
  }

  const supabase = createAdminClient();
  const { data, error } = await supabase.from("products").insert(payload).select("id").single();
  if (error) return { error: error.message };

  if (imageUrls.some((u) => u !== null)) {
    await saveImages(supabase, data.id, imageUrls, name);
  }

  revalidatePath("/produtos");
  revalidatePath("/pdv");
  revalidateTag("products");
  markLocalDataStale();
  return {};
}

export async function updateProduto(id: string, formData: FormData): Promise<{ error?: string }> {
  await requireAuth();
  const name = (formData.get("name") as string)?.trim();
  if (!name) return { error: "Nome é obrigatório." };

  const imageUrls = readImageUrls(formData);
  const payload = buildProductPayload(formData, name);

  if (isOfflineMode()) {
    offlineUpdate("products", id, payload);
    offlineDeleteWhere("product_images", "product_id", id);
    imageUrls.forEach((url, i) => {
      if (url) {
        offlineInsert("product_images", {
          product_id: id,
          url,
          alt: name,
          is_primary: i === 0,
          position: i,
        });
      }
    });
    revalidatePath("/produtos");
    revalidatePath("/pdv");
    revalidateTag("products");
    markLocalDataStale();
    return {};
  }

  const supabase = createAdminClient();
  const { error } = await supabase.from("products").update(payload).eq("id", id);
  if (error) return { error: error.message };

  await saveImages(supabase, id, imageUrls, name);

  revalidatePath("/produtos");
  revalidatePath("/pdv");
  revalidateTag("products");
  markLocalDataStale();
  return {};
}

export async function toggleProdutoAtivo(id: string, is_active: boolean): Promise<{ error?: string }> {
  await requireAuth();

  if (isOfflineMode()) {
    offlineUpdate("products", id, { is_active });
    revalidatePath("/produtos");
    revalidateTag("products");
    markLocalDataStale();
    return {};
  }

  const supabase = createAdminClient();
  const { error } = await supabase.from("products").update({ is_active }).eq("id", id);
  if (error) return { error: error.message };

  revalidatePath("/produtos");
  revalidateTag("products");
  markLocalDataStale();
  return {};
}
