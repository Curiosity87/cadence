import express from "express";
import path from "node:path";
import { createApi } from "./app.ts";
import { adoptAdminPassword } from "./auth.ts";
import { loadConfig } from "./config.ts";
import { openDatabase } from "./db.ts";
import { createGoogleProvider } from "./google.ts";
import { createMicrosoftProvider } from "./microsoft.ts";
import { createSmtpMailer } from "./notify.ts";

const production = process.env.NODE_ENV === "production";
const port = Number(process.env.PORT ?? 5173);
const app = express();
app.set("trust proxy", true);
const config = loadConfig();
const providers = { google: createGoogleProvider(config), microsoft: createMicrosoftProvider(config) };
const db = openDatabase();
adoptAdminPassword(db, process.env.ADMIN_PASSWORD ?? "");
const api = createApi(db, { config, providers, smtp: createSmtpMailer(config) });
app.use("/api", api);
setInterval(() => {
  try {
    api.sendDueReminders();
  } catch (err) {
    console.error("Reminder run failed:", err);
  }
}, 60_000);

if (production) {
  const dist = path.resolve("dist");
  app.use(express.static(dist));
  app.get("/{*path}", (_req, res) => res.sendFile(path.join(dist, "index.html")));
} else {
  const { createServer } = await import("vite");
  const vite = await createServer({ server: { middlewareMode: true }, appType: "spa" });
  app.use(vite.middlewares);
}

app.listen(port, () => console.log(`Cadence running at http://localhost:${port}`));
