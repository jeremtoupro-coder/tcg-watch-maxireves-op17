import { createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const productionUrl = (process.env.PRODUCTION_URL || "").replace(/\/$/, "");
const cloudflareToken = (process.env.CLOUDFLARE_API_TOKEN || "").trim();
const discordWebhook = (process.env.DISCORD_WEBHOOK_URL || "").trim();
const stateDirectory = process.env.WATCHDOG_STATE_DIRECTORY || ".watchdog-state";
const alertedPath = `${stateDirectory}/alerted`;
const staleMs = 3 * 60_000;

if (!productionUrl || cloudflareToken.length < 20 || !discordWebhook) {
  throw new Error("PRODUCTION_URL, CLOUDFLARE_API_TOKEN et DISCORD_WEBHOOK_URL sont obligatoires.");
}

function validDiscordWebhook(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "discord.com" || url.hostname === "discordapp.com") &&
      /^\/api(?:\/v\d+)?\/webhooks\/\d+\/[^/]+\/?$/.test(url.pathname) &&
      !url.search && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

if (!validDiscordWebhook(discordWebhook)) throw new Error("DISCORD_WEBHOOK_URL invalide.");

const auditToken = createHmac("sha256", cloudflareToken)
  .update("op-watch-safe-preview-audit-v1")
  .digest("hex");

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

async function fetchHealth() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(`${productionUrl}/scheduler-health?external=${Date.now()}`, {
      headers: { authorization: `Bearer ${auditToken}` },
      cache: "no-store",
      signal: controller.signal
    });
    const raw = await response.text();
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch {}
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timeout);
  }
}

async function alertDiscord(reason, detail) {
  const response = await fetch(discordWebhook, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: "OP Watch",
      embeds: [{
        title: "🚨 OP Watch — watchdog externe GitHub",
        url: "https://op-watch-tcg-fr.pages.dev/cockpit/",
        description: "Un contrôle exécuté hors de Cloudflare ne peut plus confirmer le scheduler OP Watch.",
        fields: [
          { name: "Incident", value: reason.slice(0, 900), inline: false },
          { name: "Détail", value: detail.slice(0, 900), inline: false },
          { name: "Action", value: "Contrôler Cloudflare Cron Triggers, Past Events et les limites du compte.", inline: false }
        ],
        footer: { text: "OP Watch • watchdog externe • maximum une alerte par heure" },
        timestamp: new Date().toISOString()
      }]
    })
  });
  if (!response.ok) throw new Error(`Discord watchdog HTTP ${response.status}`);
  await writeFile(alertedPath, new Date().toISOString(), "utf8");
}

await mkdir(stateDirectory, { recursive: true });
const alreadyAlerted = await exists(alertedPath);

async function reportIncident(status, reason, detail) {
  if (!alreadyAlerted) await alertDiscord(reason, detail);
  console.log(JSON.stringify({ status, alerted: !alreadyAlerted }));
}

let probe;
try {
  probe = await fetchHealth();
} catch (error) {
  await reportIncident("unreachable", "Worker Cloudflare injoignable", error instanceof Error ? error.message : String(error));
  process.exit(0);
}

if (!probe.ok) {
  await reportIncident("probe-error", `Sonde scheduler HTTP ${probe.status}`, "La sonde authentifiée de production a échoué.");
  process.exit(0);
}

if (probe.body?.configured === false) {
  console.log(JSON.stringify({ status: "standby", alerted: false }));
  process.exit(0);
}

const health = probe.body?.health;
const lastTick = health?.lastScheduledEvent?.receivedAt;
const armedAt = health?.armedAt;
const ageMs = Date.now() - Date.parse(lastTick || armedAt);
if (probe.body?.observed?.observedRecently !== true) {
  if (!Number.isFinite(ageMs) || ageMs >= staleMs) {
    await reportIncident("stale", "Aucun Scheduled Event Cloudflare récent", `Dernier signal : ${lastTick || "jamais"}.`);
  } else {
    console.log(JSON.stringify({ status: "arming", alerted: false }));
  }
  process.exit(0);
}

const recentRuns = [...(health?.recentAutomaticMonitoring ?? []), health?.lastFastWatch];
const successfulRun = recentRuns.find((run) => run?.status === "completed" &&
  run.completedStores > 0 && Date.now() - Date.parse(run.completedAt) < 5 * 60_000);
const arming = Number.isFinite(Date.parse(armedAt)) && Date.now() - Date.parse(armedAt) < 5 * 60_000;
if (!successfulRun && !arming) {
  await reportIncident("monitoring-stale", "Cron reçu mais cycle marchand sans succès récent",
    "Aucune boutique contrôlée avec succès sur un cycle des cinq dernières minutes.");
  process.exit(0);
}

console.log(JSON.stringify({ status: successfulRun ? "healthy" : "arming", alerted: false, checkedAt: probe.body.checkedAt }));
