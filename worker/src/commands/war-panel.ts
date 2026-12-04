import { editOriginalInteractionResponse, createInteractionFollowup } from "../discord/message-actions";
import { applicationEmojis } from "../discord/emojis";
import { isCwlWar, warAttackAllowance } from "./war-data";
import { CommandInputError } from "./command-utils";
import { interactionErrorReply, sendInteractionError } from "./errors";
import { InteractionResponseType, MessageFlags, type DiscordInteractionResponse } from "../discord/types";
import type { CommandContext } from "./types";
import { serverEmbedColor } from "./embed-color";

interface WarAttack { attackerTag: string; defenderTag: string; destructionPercentage: number; order: number; stars: number }
interface WarMember { attacks?: WarAttack[]; mapPosition: number; name: string; tag: string; townhallLevel: number }
interface WarSide { badgeUrls?: { large?: string; medium?: string }; destructionPercentage: number; members: WarMember[]; name: string; stars: number; tag: string }
interface War { attacksPerMember?: number; tag?: string; clan: WarSide; endTime: string; opponent: WarSide; preparationStartTime: string; startTime: string; state: string; teamSize: number; type?: string }
interface WarPanelData { identity: string; war: War }

const relative = (raw: string): string => {
  const iso = raw.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})\.\d{3}Z$/u, "$1-$2-$3T$4:$5:$6.000Z");
  const seconds = Date.parse(iso) / 1000;
  return Number.isFinite(seconds) ? `<t:${seconds}:R>` : "unknown";
};
const clanLink = (side: WarSide): string => `[**${side.name.replace(/[[\]*_`]/gu, "") }**](https://link.clashofclans.com/en?action=OpenClanProfile&tag=${encodeURIComponent(side.tag)})`;
const ephemeral = (data: Record<string, unknown>): DiscordInteractionResponse => ({ type: InteractionResponseType.ChannelMessageWithSource, data: { ...data, flags: MessageFlags.Ephemeral } });

export async function warPanelComponentHandler(context: CommandContext, segments: string[]): Promise<DiscordInteractionResponse> {
  const [action, rawTag, prep] = segments;
  const guildId = context.interaction.guild_id;
  const messageId = context.interaction.message?.id;
  if (!guildId || !messageId || !action || !rawTag || !/^\d{10}$/u.test(prep ?? "")
    || !["refresh", "attacks", "defenses", "opponent"].includes(action) || !/^[A-Z0-9]{3,15}$/u.test(rawTag)) {
    return interactionErrorReply(new CommandInputError("This war panel is invalid."),context.interaction);
  }
  let result: WarPanelData;
  try {
    result = await context.services.api.get<WarPanelData>(`/v2/bot/war-panel/${guildId}/${messageId}/${encodeURIComponent(`#${rawTag}`)}`);
  } catch (error) {
    return interactionErrorReply(error,context.interaction);
  }
  if (result.identity !== `#${rawTag}v${result.war.clan.tag === `#${rawTag}` ? result.war.opponent.tag : result.war.clan.tag}-${prep}`) {
    return interactionErrorReply(new CommandInputError("This war panel belongs to a different war."),context.interaction);
  }
  const war = result.war;
  const own = war.clan.tag === `#${rawTag}` ? war.clan : war.opponent;
  const other = own === war.clan ? war.opponent : war.clan;
  if (action === "opponent") {
    const tag = other.tag.slice(1);
    return ephemeral({ components: [{ type: 1, components: [
      { type: 2, style: 5, label: "Opponent Link", url: `https://link.clashofclans.com/en?action=OpenClanProfile&tag=${encodeURIComponent(other.tag)}` },
      { type: 2, style: 5, label: "Clash of Stats", url: `https://www.clashofstats.com/clans/${tag}/summary` },
      { type: 2, style: 5, label: "Chocolate Clash", url: `https://fwa.chocolateclash.com/cc_n/clan.php?tag=${tag}` },
    ] }] });
  }
  const [color, emoji]=await Promise.all([serverEmbedColor(context),applicationEmojis(context.services.discordRest)]);
  const formatIcon = (name: string | number, fallback: string) => emoji.get(name) || fallback;
  const formatStars = (stars: number) => {
    const custom = emoji.warStars(stars);
    if (custom) return custom;
    const earned = Number.isFinite(stars) ? Math.max(0, Math.min(3, Math.trunc(stars))) : 0;
    return "★".repeat(earned) + "☆".repeat(3 - earned);
  };
  if (action === "refresh") {
    const state = war.state === "preparation" ? "In Prep" : war.state === "warEnded" ? "War Over" : "In War";
    // Match Tracking's war_panel state colors instead of the guild's default
    // embed color so refreshing a war panel does not recolor it purple.
    const panelColor = war.state === "preparation" ? 0xf1c40f : war.state === "warEnded" ? 0xe74c3c : 0x2ecc71;
    const warTypeLabel = isCwlWar(war)
      ? "CWL"
      : !war.type || war.type.toLowerCase() === "random"
        ? "Regular"
        : war.type[0]!.toUpperCase() + war.type.slice(1);
    const when = war.state === "preparation" ? `Starting: ${relative(war.startTime)}` : war.state === "warEnded" ? `Ended: ${relative(war.endTime)}` : `Ending: ${relative(war.endTime)}`;
    const count = (side: WarSide) => side.members.reduce((total, member) => total + (member.attacks?.length ?? 0), 0);
    const maximum = war.teamSize * warAttackAllowance(war);
    const formatHits = (used: number) => (maximum ? `${used}/${maximum}` : String(used));
    // Keep custom application emojis, padded stats, and the icon-only Refresh
    // button aligned with Tracking's discordWarPanelMessage so manual refreshes
    // do not fall back to Unicode icons or leave text-labeled Refresh buttons.
    const stats =
      `\`${formatHits(count(own)).padEnd(7)}\`${formatIcon("animated_clash_swords", "⚔️")}\`${formatHits(count(other)).padStart(7)}\`\n` +
      `\`${String(own.stars).padEnd(7)}\`${formatIcon("war_star", "★")}\`${String(other.stars).padStart(7)}\`\n` +
      `\`${`${own.destructionPercentage.toFixed(2)}%`.padEnd(7)}\`${formatIcon("broken_sword", "🗡️")}\`${`${other.destructionPercentage.toFixed(2)}%`.padStart(7)}\``;
    const composition = (side: WarSide) => {
      const counts = new Map<number, number>();
      for (const member of side.members) counts.set(member.townhallLevel, (counts.get(member.townhallLevel) ?? 0) + 1);
      return [...counts].sort((a, b) => b[0] - a[0]).map(([level, amount]) => `${formatIcon(level, `TH${level} `)}\`${amount}\``).join(" ");
    };
    const recent = [...own.members.flatMap((member) => (member.attacks ?? []).map((attack) => ({ member, attack, defense: false }))),
      ...other.members.flatMap((member) => (member.attacks ?? []).map((attack) => ({ member, attack, defense: true })))]
      .sort((a, b) => b.attack.order - a.attack.order).slice(0, 5)
      .map(({ member, attack, defense }) => `${defense ? formatIcon("shield", "🛡️") : formatIcon("clash_sword", "⚔️")}\`${String(Math.round(attack.destructionPercentage)).padStart(3)}%\`${formatStars(attack.stars)}\`${member.name}\``).join("\n");
    const refresh = emoji.component("refresh");
    const refreshEmoji = refresh ? { id: refresh.id, name: refresh.name, animated: refresh.animated } : { name: "🔄" };
    const buttonId = (kind: string) => `ck:war:${kind}:${rawTag}:${prep}`;
    return { type: InteractionResponseType.UpdateMessage, data: {
      embeds: [{
        color: panelColor,
        description: clanLink(own), thumbnail: { url: own.badgeUrls?.large ?? own.badgeUrls?.medium },
        footer: { text: `${warTypeLabel} War` },
        fields: [
          { name: "War Against", value: `${clanLink(other)} (${other.tag})` },
          { name: "War State", value: `${state} (${war.teamSize} vs ${war.teamSize})\n${when}\n[*View War Timeline*](https://api.clashk.ing/timeline/${encodeURIComponent(own.tag)})` },
          { name: "War Stats", value: stats },
          { name: "War Composition", value: `${own.name}\n${composition(own)}\n${other.name}\n${composition(other)}` },
          ...(recent ? [{ name: "Last 5 attacks/defenses", value: recent.slice(0, 1024) }] : []),
        ],
      }],
      components: [{
        type: 1,
        components: [
          { type: 2, style: 2, emoji: refreshEmoji, custom_id: buttonId("refresh") },
          { type: 2, style: 2, label: "Attacks", custom_id: buttonId("attacks") },
          { type: 2, style: 2, label: "Defenses", custom_id: buttonId("defenses") },
          { type: 2, style: 3, label: "Opponent", custom_id: buttonId("opponent") },
        ],
      }],
    } };
  }
  const byTag = new Map([...own.members, ...other.members].map((member) => [member.tag, member]));
  const lines: string[] = [];
  const missing: string[] = [];
  for (const member of own.members) {
    const attacks = action === "attacks" ? member.attacks ?? [] : other.members.flatMap((opponent) => opponent.attacks ?? []).filter((attack) => attack.defenderTag === member.tag);
    const thIcon = formatIcon(member.townhallLevel, `TH${member.townhallLevel}`);
    if (attacks.length === 0) { missing.push(`➼ ${thIcon} ${member.name}`); continue; }
    lines.push(`\n${thIcon} **${member.name}**`);
    for (const attack of attacks) {
      const base = byTag.get(action === "attacks" ? attack.defenderTag : attack.attackerTag)?.mapPosition;
      lines.push(`➼ ${attack.destructionPercentage}%${formatStars(attack.stars)}${base ? ` (${base})` : ""}`);
    }
  }
  const title = `${own.name} ${action === "attacks" ? "War Attacks" : "Defenses Taken"}`;
  const description = lines.join("\n");
  const embeds = (description.match(/[\s\S]{1,3500}/gu) ?? ["No attacks yet."]).map((value, index) => ({ title: index ? `${title} (continued)` : title, description: value, color,
    thumbnail: own.badgeUrls?.large ? { url: own.badgeUrls.large } : undefined }));
  if (missing.length) embeds.push({ title: action === "attacks" ? "No attacks done" : "No defenses taken", description: missing.join("\n").slice(0, 3500), color, thumbnail: undefined });
  return ephemeral({ embeds: embeds.slice(0, 10) });
}

export async function dispatchWarPanel(context: CommandContext, waitUntil?: (promise: Promise<unknown>) => void) {
  const run = () => warPanelComponentHandler(context, (context.interaction.data?.custom_id ?? "").split(":").slice(2));
  if (!waitUntil) return run();
  waitUntil(run().then(response => response.type === InteractionResponseType.UpdateMessage
    ? editOriginalInteractionResponse(context.services.discordRest,context.interaction.token,response.data ?? {})
    : createInteractionFollowup(context.services.discordRest,context.interaction.token,response.data ?? {}))
    .catch((error) => sendInteractionError(context,error)));
  return { type: InteractionResponseType.DeferredUpdateMessage };
}
