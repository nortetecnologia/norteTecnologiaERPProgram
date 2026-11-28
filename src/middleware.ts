import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { extractRole } from "@/lib/auth";

const OPERATOR_BLOCKED = ["/configuracoes", "/relatorios", "/busca"];

/** Extrai o project ref do Supabase URL (ex.: "abc123" de "https://abc123.supabase.co") */
function getSupabaseProjectRef(url: string): string {
  try {
    return new URL(url).hostname.split(".")[0];
  } catch {
    return "";
  }
}

/** Decodifica o payload de um JWT (Base64URL) sem verificação de rede. Funciona offline. */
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
 * Lê o access_token Supabase dos cookies do request.
 * Suporta cookie direto ("sb-xxx-auth-token") e fragmentado ("sb-xxx-auth-token.0", ".1", ...).
 */
function getAccessTokenFromCookies(
  request: NextRequest,
  projectRef: string
): string | null {
  const all = request.cookies.getAll();
  const base = `sb-${projectRef}-auth-token`;

  // Cookie direto
  const direct = all.find((c) => c.name === base);
  if (direct) {
    try {
      const parsed = JSON.parse(direct.value);
      if (typeof parsed?.access_token === "string") return parsed.access_token;
    } catch {
      // Talvez o valor seja o JWT diretamente
      if (direct.value.split(".").length === 3) return direct.value;
    }
  }

  // Cookies fragmentados (.0, .1, ...)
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

  return null;
}

/**
 * Lógica de roteamento para usuário autenticado (online ou offline).
 * Retorna o NextResponse adequado (redirect ou supabaseResponse).
 */
function handleAuthenticatedUser(
  request: NextRequest,
  supabaseResponse: NextResponse,
  appMetadata: Record<string, unknown> | null | undefined,
  pathname: string,
  isLoginPage: boolean,
  isPublicAuthPage: boolean
): NextResponse {
  const role = extractRole(appMetadata as Record<string, unknown>);

  if (!role) {
    if (!isLoginPage && !isPublicAuthPage) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      url.searchParams.set("error", "unauthorized");
      return NextResponse.redirect(url);
    }
    return supabaseResponse;
  }

  if (isLoginPage) {
    const url = request.nextUrl.clone();
    url.pathname = "/dashboard";
    return NextResponse.redirect(url);
  }

  if (
    role === "operador" &&
    OPERATOR_BLOCKED.some((p) => pathname.startsWith(p))
  ) {
    const url = request.nextUrl.clone();
    url.pathname = "/dashboard";
    url.searchParams.set("error", "acesso_restrito");
    return NextResponse.redirect(url);
  }

  return supabaseResponse;
}

export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const pathname = request.nextUrl.pathname;
  const isLoginPage = pathname === "/login";
  const isPublicAuthPage =
    pathname === "/esqueci-senha" || pathname === "/redefinir-senha";
  const isPublicAsset =
    pathname.startsWith("/_next") ||
    pathname.startsWith("/icons") ||
    pathname === "/manifest.json" ||
    pathname === "/sw.js" ||
    pathname === "/favicon.ico" ||
    /\.(png|jpg|jpeg|gif|ico|svg|webp|woff2?|ttf|otf)$/i.test(pathname);

  if (isPublicAsset) return supabaseResponse;

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    if (!isLoginPage) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      return NextResponse.redirect(url);
    }
    return supabaseResponse;
  }

  // createServerClient fora do try para ficar acessível no catch (fallback offline)
  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) =>
          request.cookies.set(name, value)
        );
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        );
      },
    },
  });

  try {
    // getUser() verifica o JWT no servidor Supabase e retorna app_metadata atualizado.
    // Requer internet — no catch há fallback offline.
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      if (!isLoginPage && !isPublicAuthPage) {
        const url = request.nextUrl.clone();
        url.pathname = "/login";
        return NextResponse.redirect(url);
      }
      return supabaseResponse;
    }

    return handleAuthenticatedUser(
      request,
      supabaseResponse,
      user.app_metadata,
      pathname,
      isLoginPage,
      isPublicAuthPage
    );
  } catch {
    // Erro de rede (offline) — fallback em 2 camadas para sessão em cache

    // 1ª camada: getSession() — lê o JWT do cookie sem rede se o token tem < 1h
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (session?.user) {
        return handleAuthenticatedUser(
          request,
          supabaseResponse,
          session.user.app_metadata,
          pathname,
          isLoginPage,
          isPublicAuthPage
        );
      }
    } catch {}

    // 2ª camada: decodifica o access_token JWT do cookie diretamente,
    // sem verificação de rede e sem exigir que o token esteja válido.
    // Permite iniciar o app offline mesmo com token expirado (enquanto o
    // refresh_token ainda existir, i.e., dentro de ~60 dias após o último login).
    try {
      const projectRef = getSupabaseProjectRef(supabaseUrl);
      const accessToken = getAccessTokenFromCookies(request, projectRef);
      if (accessToken) {
        const claims = decodeJwtPayload(accessToken);
        if (claims?.sub) {
          return handleAuthenticatedUser(
            request,
            supabaseResponse,
            (claims.app_metadata as Record<string, unknown>) ?? {},
            pathname,
            isLoginPage,
            isPublicAuthPage
          );
        }
      }
    } catch {}

    // Nenhum fallback funcionou — redireciona para login
    if (!isLoginPage && !isPublicAuthPage) {
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      return NextResponse.redirect(url);
    }
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon\\.ico|icons|manifest\\.json|sw\\.js|[^/]+\\.[a-zA-Z]+$).*)",
  ],
};
