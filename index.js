import "dotenv/config";
import fs from "fs";
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits,
  EmbedBuilder,
  MessageFlags
} from "discord.js";

/* ===================== ENV ===================== */

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.GUILD_ID;
const ALERT_CHANNEL_ID = process.env.ALERT_CHANNEL_ID;

if (!TOKEN || !GUILD_ID || !ALERT_CHANNEL_ID) {
  console.error("❌ Missing .env values. Need DISCORD_TOKEN, GUILD_ID, ALERT_CHANNEL_ID");
  process.exit(1);
}

/* ===================== LOAD items.json ===================== */

let PRICE_MAP = {};
try {
  const raw = JSON.parse(fs.readFileSync("./items.json", "utf8"));
  PRICE_MAP = raw.prices || {};
} catch (e) {
  console.error("❌ Could not read items.json. Make sure it exists and is valid JSON.");
  console.error(e);
  process.exit(1);
}

const CANON_ITEMS = Object.keys(PRICE_MAP);
if (!CANON_ITEMS.length) {
  console.error('❌ items.json has no prices. Expected: { "prices": { "Magic Fruit": 30000 } }');
  process.exit(1);
}

console.log("✅ Loaded prices:", CANON_ITEMS.length);

/* ===================== HELPERS ===================== */

const normalize = (s) =>
  String(s).toLowerCase().trim().replace(/\s+/g, " ");

function fmtCoins(n) {
  return `💰 ${Number(n).toLocaleString()}`;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[m][n];
}

// normalized canon -> canon
const canonNormMap = new Map();
for (const item of CANON_ITEMS) canonNormMap.set(normalize(item), item);

function bestMatch(inputName) {
  const n = normalize(inputName);
  if (!n) return null;

  // exact (case/space insensitive)
  if (canonNormMap.has(n)) return canonNormMap.get(n);

  // fuzzy
  let best = null;
  let bestDist = Infinity;

  for (const canon of CANON_ITEMS) {
    const d = levenshtein(n, normalize(canon));
    if (d < bestDist) {
      bestDist = d;
      best = canon;
    }
  }

  // allow small typos
  const len = Math.max(n.length, normalize(best || "").length);
  const maxDist = Math.max(2, Math.floor(len * 0.25)); // 25% length, min 2

  if (best && bestDist <= maxDist) return best;
  return null;
}

// Supports:
// "Magic Fruit x2"
// "Magic Fruit 2x"
// Commas OR new lines
function parseStock(text) {
  const parts = String(text)
    .split(/\r?\n|,/)
    .map((x) => x.trim())
    .filter(Boolean);

  const items = [];
  for (const line of parts) {
    const m = line.match(/^(.*?)(?:\s*(?:x\s*(\d+)|(\d+)\s*x))?\s*$/i);
    const name = (m?.[1] || "").trim();
    let qty = parseInt(m?.[2] || m?.[3] || "1", 10);
    if (!Number.isFinite(qty) || qty < 1) qty = 1;
    items.push({ name, qty });
  }
  return items;
}

// Discord embed description max is 4096 chars.
// This chunks lines safely so it never crashes.
function chunkLines(lines, maxChars = 3900) {
  const chunks = [];
  let cur = "";

  for (const line of lines) {
    const add = (cur ? "\n" : "") + line;
    if ((cur + add).length > maxChars) {
      if (cur) chunks.push(cur);
      cur = line;
    } else cur += add;
  }

  if (cur) chunks.push(cur);
  return chunks;
}

/* ===================== DISCORD CLIENT ===================== */

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

/* ===================== COMMANDS ===================== */

const commands = [
  new SlashCommandBuilder().setName("items").setDescription("Show all items"),

  new SlashCommandBuilder()
    .setName("stocktext")
    .setDescription("Post merchant stock (mods only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addStringOption((o) =>
      o.setName("list").setDescription("Paste stock list").setRequired(true)
    )
    .addBooleanOption((o) =>
      o.setName("pingeveryone").setDescription("Ping @everyone too?")
    )
].map((c) => c.toJSON());

client.once("ready", async () => {
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationGuildCommands(client.user.id, GUILD_ID), { body: commands });

  console.log(`✅ Bot ready as ${client.user.tag}`);
});

/* ===================== INTERACTIONS ===================== */

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  try {
    if (interaction.commandName === "items") {
      await interaction.reply({
        content: CANON_ITEMS.join("\n"),
        flags: MessageFlags.Ephemeral
      });
      return;
    }

    if (interaction.commandName === "stocktext") {
      // IMPORTANT: defer so it never times out
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const text = interaction.options.getString("list", true);
      const pingEveryone = interaction.options.getBoolean("pingeveryone") ?? false;

      console.log("STOCKTEXT RAW:", text);

      const parsed = parseStock(text);

      const merged = new Map(); // canon -> qty
      const fixed = [];
      const unknown = [];

      for (const it of parsed) {
        const canon = bestMatch(it.name);
        if (!canon) {
          unknown.push(it.name);
          continue;
        }
        if (normalize(it.name) !== normalize(canon)) fixed.push(`"${it.name}" → "${canon}"`);
        merged.set(canon, (merged.get(canon) || 0) + it.qty);
      }

      const final = [...merged.entries()].map(([name, qty]) => ({ name, qty }));

      if (!final.length) {
        await interaction.editReply(
          `❌ Nothing matched.\nUnknown: ${unknown.length ? unknown.join(", ") : "(none)"}`
        );
        return;
      }

      const channel = await client.channels.fetch(ALERT_CHANNEL_ID);
      const guild = channel.guild;

      // roles: role name must match item name
      const roleByNorm = new Map();
      guild.roles.cache.forEach((r) => roleByNorm.set(normalize(r.name), r));

      const roleMentions = [];
      const roleIds = [];
      const missingRoles = [];

      for (const it of final) {
        const role = roleByNorm.get(normalize(it.name));
        if (role) {
          roleMentions.push(`<@&${role.id}>`);
          roleIds.push(role.id);
        } else missingRoles.push(it.name);
      }

      // lines + total
      let total = 0;
      const lines = final
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((x) => {
          const p = PRICE_MAP[x.name];
          if (typeof p === "number") total += p * x.qty;
          const pText = typeof p === "number" ? fmtCoins(p) : "💰 ?";
          return `• **${x.name}** — ${x.qty}x  ${pText} ✅`;
        });

      const chunks = chunkLines(lines);

      const mentionBlock =
        (pingEveryone ? "@everyone\n" : "") +
        (roleMentions.length ? roleMentions.join(" ") : "");

      // Send 1 or multiple embed messages safely
      for (let i = 0; i < chunks.length; i++) {
        const embed = new EmbedBuilder()
          .setTitle("Current Merchant Stock")
          .setDescription(chunks[i]);

        if (i === chunks.length - 1) {
          embed.setFooter({
            text: `Total: ${fmtCoins(total)} • Confirmed <t:${Math.floor(Date.now() / 1000)}:R>`
          });
        }

        await channel.send({
          content: i === 0 ? (mentionBlock || undefined) : undefined,
          embeds: [embed],
          allowedMentions:
            i === 0
              ? { parse: pingEveryone ? ["everyone"] : [], roles: roleIds }
              : { parse: [], roles: [] }
        });
      }

      // Ephemeral debug response so you can see what happened
      const debug = [];
      debug.push(`✅ Posted ${final.length} item(s).`);
      if (roleMentions.length) debug.push(`🔔 Pinged ${roleMentions.length} role(s).`);
      if (missingRoles.length) debug.push(`⚠ Missing roles (no ping): ${missingRoles.join(", ")}`);
      if (fixed.length) debug.push(`🛠 Auto-fixed:\n- ${fixed.slice(0, 8).join("\n- ")}${fixed.length > 8 ? "\n- ..." : ""}`);
      if (unknown.length) debug.push(`❓ Unknown ignored: ${unknown.join(", ")}`);

      await interaction.editReply(debug.join("\n"));
      return;
    }
  } catch (err) {
    console.error("❌ Interaction error:", err);

    // ensure user still gets a reply
    try {
      if (interaction.deferred) {
        await interaction.editReply("❌ Bot error. Check the PowerShell console for the red error.");
      } else if (!interaction.replied) {
        await interaction.reply({ content: "❌ Bot error. Check PowerShell.", flags: MessageFlags.Ephemeral });
      }
    } catch {}
  }
});

/* ===================== START ===================== */

client.login(TOKEN);