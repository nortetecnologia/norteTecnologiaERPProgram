import { cache } from "react";
import { cookies } from "next/headers";
import { createClient } from "./supabase/server";
import { createAdminClient } from "./supabase/admin";
import { redirect } from "next/navigation";

export type ERPRole = "admin" | "operador";

/** Reads the ERP role from Supabase app_metadata. Any authenticated user defaults to "operador". */
export function extractRole(appMetadata: Record<string, unknown> | null | undefined): ERPRole | null {
  const role = appMetadata?.erp_role;
  if (role === "admin") return "admin";
  if (role === "operador" || role === undefined || role === null) return "operador";
  return null;
}

/** Decodifica o payload de um JWT (Base64URL) sem verificação de rede. */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const [, payloadB64] = token.split(".");
    if (!payloadB64) return null;
    let b64 = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    return JSON.parse(atob(b64));
  } catch {
    return null;
  }
}

/**
 * Lê o access_token Supabase dos cookies do Next.js (Server Component context).
 * Fallback offline: funciona mesmo com token expirado.
 */
async function readAccessTokenFromCookies(): Promise<string | null> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl) return null;

  let projectRef: string;
  try {
    projectRef = new URL(supabaseUrl).hostname.split(".")[0];
  } catch {
    return null;
  }

  try {
    const cookieStore = await cookies();
    const base = `sb-${projectRef}-auth-token`;

    const direct = cookieStore.get(base);
    if (direct) {
      try {
        const parsed = JSON.parse(direct.value);
        if (typeof parsed?.access_token === "string") return parsed.access_token;
      } catch {
        if (direct.value.split(".").length === 3) return direct.value;
      }
    }

    const all = cookieStore.getAll();
    const chunks = all
      .filter((c) => c.name.startsWith(`${base}.`))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (chunks.length > 0) {
      try {
        const combined = chunks.map((c) => c.value).join("");
        const parsed = JSON.parse(combined);
        if (typeof parsed?.access_token === "string") return parsed.access_token;
      } catch {}
    }
  } catch {}

  return null;
}

/**
 * Fetches the current user and their ERP role.
 *
 * Camada 1: getSession() — lê JWT do cookie sem rede (funciona se token < 1h).
 * Camada 2: decode manual do JWT do cookie — funciona com token expirado
 *           (até ~60 dias após o último login online).
 *
 * Wrapped in React cache() so multiple calls within the same request are deduplicated.
 */
export const requireAuth = cache(async (): Promise<{ userId: string; role: ERPRole }> => {
  const supabase = await createClient();

  // Camada 1: getSession() sem rede se token fresco
  let session = null;
  try {
    const { data } = await supabase.auth.getSession();
    session = data.session;
  } catch {}

  if (session?.user) {
    const role = extractRole(session.user.app_metadata);
    if (role) {
      if (role !== "admin" && role !== "operador") {
        // Sem papel ERP válido — tenta sign out se online
        try { await supabase.auth.signOut(); } catch {}
        redirect("/login?error=unauthorized");
      }
      return { userId: session.user.id, role };
    }
    // Papel inválido
    try { await supabase.auth.signOut(); } catch {}
    redirect("/login?error=unauthorized");
  }

  // Camada 2: decode manual do JWT do cookie (offline / token expirado)
  const accessToken = await readAccessTokenFromCookies();
  if (accessToken) {
    const claims = decodeJwtPayload(accessToken);
    if (claims?.sub) {
      const role = extractRole((claims.app_metadata as Record<string, unknown>) ?? {});
      if (role) return { userId: claims.sub as string, role };
    }
  }

  redirect("/login");
});

/** Like requireAuth but also demands admin role. */
export async function requireAdmin(): Promise<{ userId: string; role: "admin" }> {
  const { userId, role } = await requireAuth();
  if (role !== "admin") redirect("/login?error=forbidden");
  return { userId, role: "admin" };
}

/**
 * Grants or revokes ERP access for a user via Supabase admin API.
 * Only called from server actions guarded by requireAdmin().
 */
export async function setUserERPRole(userId: string, role: ERPRole | null) {
  const supabase = createAdminClient();
  const { error } = await supabase.auth.admin.updateUserById(userId, {
    app_metadata: { erp_role: role ?? null },
  });
  if (error) throw new Error(error.message);
}
