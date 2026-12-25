// Signing in as the member, the OAuth way, once per computer: Cognito's own sign-in pages (the
// same user pool as the app; the emailed code), code flow with PKCE, the browser coming
// back to http://localhost:<callbackPort>/callback where this process listens for a few
// minutes. The client is the pool's "local-mcp" client (infra/mcp_local.tf), whose tokens
// carry aws.cognito.signin.user.admin, so the chat's WebSocket accepts them like the app's.
//
// The renewal token (1 year) and the member's email are kept in the secret store (Keychain
// or DPAPI, "refresh-token"); access tokens (1 hour) live in memory only and are renewed silently.
// Nothing here prints a token.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { APP_NAME } from "./app-name.mjs";

const SIGN_IN_ACCOUNT = "refresh-token";
const SCOPES = "openid email aws.cognito.signin.user.admin";
const SIGN_IN_WAIT_MS = 10 * 60 * 1000;
const RENEW_BEFORE_EXPIRY_MS = 5 * 60 * 1000;

export class SignedOut extends Error {
  name = "SignedOut";
}


export function createAuth({ settings, secrets, fetchImpl = fetch, openBrowser = openInBrowser, onBrowserFailed = null, log = () => {} }) {
  let access = null;            // { token, expiresAt }
  let signingIn = null;         // the running sign-in, if any

  return { email, isSignedIn, accessToken, signIn, startSignIn, signOut, signInUrlForTests: null };


  async function email() {
    return (await secrets.get(SIGN_IN_ACCOUNT))?.email || "";
  }


  async function isSignedIn() {
    return Boolean(await secrets.get(SIGN_IN_ACCOUNT));
  }


  // A fresh access token, renewed from the Keychain's renewal token when needed.
  async function accessToken() {
    if (access && access.expiresAt - Date.now() > RENEW_BEFORE_EXPIRY_MS) return access.token;

    const stored = await secrets.get(SIGN_IN_ACCOUNT);

    if (!stored) throw new SignedOut("not signed in");

    const answer = await tokenRequest({ grant_type: "refresh_token", client_id: settings.clientId, refresh_token: stored.refresh_token });

    if (answer.error === "invalid_grant") {
      await secrets.remove(SIGN_IN_ACCOUNT);
      throw new SignedOut("the sign-in has expired or was revoked");
    }

    if (!answer.access_token) throw new Error(`Cognito did not renew the sign-in (${answer.error || "no token"})`);

    access = { token: answer.access_token, expiresAt: Date.now() + Number(answer.expires_in || 3600) * 1000 };

    return access.token;
  }


  // Starts a sign-in in the background (the browser opens); a second call joins the first.
  function startSignIn() {
    signingIn ||= signIn().finally(() => { signingIn = null; });
    signingIn.catch((error) => log(`sign-in did not finish: ${error.message}`));

    return signingIn;
  }


  // Opens Cognito's sign-in page and waits for the browser to come back with a code.
  async function signIn() {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const redirectUri = `http://localhost:${settings.callbackPort}/callback`;
    const authorizeUrl = `${settings.signInUrl}/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: settings.clientId,
      redirect_uri: redirectUri,
      scope: SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    })}`;

    // If no browser opens (none set up, or a remote session), the address is shown instead
    // and the wait goes on: the member can open it by hand.
    const openPage = () => Promise.resolve(openBrowser(authorizeUrl)).catch((error) => {
      (onBrowserFailed || ((url) => log(`could not open the browser (${error.message}); open this address: ${url}`)))(authorizeUrl);
    });
    const code = await waitForCallback(settings.callbackPort, state, openPage);
    const answer = await tokenRequest({ grant_type: "authorization_code", client_id: settings.clientId, code, redirect_uri: redirectUri, code_verifier: verifier });

    if (!answer.refresh_token || !answer.id_token) throw new Error(`Cognito did not finish the sign-in (${answer.error || "no token"})`);

    const signedInEmail = claimsOf(answer.id_token).email;

    if (!signedInEmail) throw new Error("the sign-in has no email");

    await secrets.set(SIGN_IN_ACCOUNT, { refresh_token: answer.refresh_token, email: signedInEmail, signed_in_at: Date.now() });
    access = { token: answer.access_token, expiresAt: Date.now() + Number(answer.expires_in || 3600) * 1000 };

    return signedInEmail;
  }


  async function signOut() {
    access = null;
    await secrets.remove(SIGN_IN_ACCOUNT);
  }


  async function tokenRequest(fields) {
    const response = await fetchImpl(`${settings.signInUrl}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

    return response.json().catch(() => ({ error: `status ${response.status}` }));
  }
}


// The local page the browser comes back to. Listens on localhost (IPv4 and IPv6) only.
function waitForCallback(port, expectedState, whenListening) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const timer = setTimeout(() => finish(new Error("nobody signed in within 10 minutes")), SIGN_IN_WAIT_MS);
    let finished = false;

    const handler = (request, response) => {
      const url = new URL(request.url, `http://localhost:${port}`);

      if (url.pathname !== "/callback") {
        response.writeHead(404).end();
        return;
      }

      const code = url.searchParams.get("code");
      const ok = code && url.searchParams.get("state") === expectedState;

      response.writeHead(ok ? 200 : 400, { "Content-Type": "text/html; charset=utf-8" });
      response.end(page(ok ? `Signed in. ${APP_NAME} on this computer is ready: you can close this tab and go back to Claude Code.` : "The sign-in did not finish. Ask Claude Code to try again."));

      finish(ok ? null : new Error(url.searchParams.get("error_description") || url.searchParams.get("error") || "the sign-in came back without a code"), code);
    };

    let listening = 0;

    for (const host of ["127.0.0.1", "::1"]) {
      const server = createServer(handler);

      servers.push(server);
      server.on("error", (error) => {
        if (host === "127.0.0.1") finish(new Error(`cannot listen on localhost:${port} (${error.code})`));
      });
      server.listen(port, host, () => {
        listening += 1;

        if (listening === 1) Promise.resolve(whenListening()).catch((error) => finish(error));
      });
    }

    function finish(error, code) {
      if (finished) return;

      finished = true;
      clearTimeout(timer);

      for (const server of servers) server.close();

      if (error) reject(error);
      else resolve(code);
    }
  });
}


function page(text) {
  return `<!doctype html><meta charset="utf-8"><title>${APP_NAME}</title><body style="font:16px system-ui;background:#111;color:#eee;padding:40px">${text}</body>`;
}


export function claimsOf(jwt) {
  try {
    return JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return {};
  }
}


// The system's default browser. No shell is involved, so the address's & and ? stay as
// they are (cmd's `start` would cut the address at the first &).
export function browserCommand(url, platform = process.platform) {
  if (platform === "darwin") return ["/usr/bin/open", [url]];
  if (platform === "win32") return ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];

  return ["xdg-open", [url]];
}


function openInBrowser(url) {
  const [command, args] = browserCommand(url);

  return new Promise((resolve, reject) => execFile(command, args, { windowsHide: true }, (error) => (error ? reject(error) : resolve())));
}
