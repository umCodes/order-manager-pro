import { createInterface } from "node:readline/promises";
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } from "../constants/env.js";

/**
 * One-time setup for the Google Contacts sync: prints a sign-in link, then
 * trades the code Google gives back for the GOOGLE_REFRESH_TOKEN to put in
 * the backend's environment. Run from backend/ with GOOGLE_CLIENT_ID and
 * GOOGLE_CLIENT_SECRET already in .env:
 *
 *   npx tsx src/dev/googleContactsAuth.ts
 *
 * Sign in with the Google account whose Contacts should receive customers.
 */
const REDIRECT_URI = "http://localhost:53682";
const SCOPE = "https://www.googleapis.com/auth/contacts";

if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    console.error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env first.");
    process.exit(1);
}

const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
authUrl.search = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
}).toString();

console.log("\n1. Open this link and allow access:\n\n" + authUrl + "\n");
console.log("2. The browser then lands on a page that won't load (localhost). That's expected.");
console.log("   Copy the value after `code=` in its address bar (up to `&`).\n");

const rl = createInterface({ input: process.stdin, output: process.stdout });
const code = decodeURIComponent((await rl.question("Paste the code: ")).trim());
rl.close();

const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
        code,
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: REDIRECT_URI,
        grant_type: "authorization_code",
    }),
});
const data: any = await response.json();
if (!data.refresh_token) {
    console.error("\nNo refresh token came back:", data);
    process.exit(1);
}
console.log("\nAdd this to the backend's environment:\n\nGOOGLE_REFRESH_TOKEN=" + data.refresh_token + "\n");
