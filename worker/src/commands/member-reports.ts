import { editOriginalInteractionResponse } from "../discord/message-actions";
import { sendInteractionError } from "./errors";
import { builderLeagues } from "./builder-leagues";
import { compactTableRow, COMPACT_TABLE } from "./display-width";
import { withClanSelector } from "./clan-controls";
import { actionRow, legacyMessage } from "../discord/components";
import { InteractionResponseType } from "../discord/types";
import {
  CommandInputError,
  OptionType,
  normalizeTag,
  requireGuildId,
  stringOption,
} from "./command-utils";
import { emojis } from "./game-common";
import { serverEmbedColor } from "./embed-color";
import type { ApplicationCommandOption, CommandContext } from "./types";

type Scope = "clan" | "family";
interface Member {
  tag: string;
  name: string;
  townHallLevel?: number;
  role?: string;
  trophies?: number;
  builderBaseTrophies?: number;
  versusTrophies?: number;
  expLevel?: number;
  donations?: number;
  donationsReceived?: number;
  warStars?: number;
  attackWins?: number;
  defenseWins?: number;
  clanCapitalContributions?: number;
  leagueTier?: { id: number; name: string };
  league?: { name: string };
  heroes?: Array<{ level: number }>;
  clan?: { tag: string };
}
interface Clan {
  tag: string;
  name: string;
  memberList: Member[];
  badgeUrls?: { small?: string };
}
const metrics: Record<
  string,
  { label: string; key: keyof Member; full?: boolean; icon?: string; text?: boolean }
> = {
  townhall: { label: "Town Hall", key: "townHallLevel" },
  name: { label: "Name", key: "name", text: true },
  tag: { label: "Player tag", key: "tag", text: true },
  role: { label: "Clan role", key: "role", text: true },
  league_trophies: { label: "League & Trophies", key: "trophies" },
  builder_trophies: {
    label: "Builder Base Trophies",
    key: "builderBaseTrophies",
  },
  experience: { label: "Experience level", key: "expLevel" },
  war_stars: { label: "War stars", key: "warStars", full: true },
  capital: {
    label: "Capital contributions",
    key: "clanCapitalContributions",
    full: true,
  },
  heroes: { label: "Total hero levels", key: "heroes", full: true },
};
const groups = {
  townhall: "Town Hall",
  role: "Clan role",
  league: "Ranked league",
  location: "Ranking location",
};
// A report covers at most 200 clans of 50 members, so with one player per page
// the last generated page index is 9999. Navigation buttons must stay valid.
const MAX_PAGE = 200 * 50 - 1;

// The assembled report data (members, plus the profiles a sort needs) is cached for
// 5 minutes as one entry, so Next, Previous and sort or clan changes do not refetch
// it. A whole report is one entry on purpose: a family of 200 clans needs thousands of
// reads, which would evict each other from a per-read cache. A new slash command and
// the Refresh button skip the read but still store the fresh result. This lives in
// the Worker isolate (like the embed colour and emoji caches), so it is best effort.
// Memory is bounded by the number of retained members, not only by entry count, and
// expired entries are swept on every store so they never linger until re-requested.
const REPORT_CACHE_TTL_MS = 5 * 60_000;
const REPORT_CACHE_MAX = 1000;
// One report holds up to 10,000 members; at roughly 1 KB each this keeps the cache
// near 12 MB, far below the 128 MB Worker budget.
const REPORT_CACHE_MAX_WEIGHT = 12_000;
type CacheEntry = { expires: number; weight: number; value: Promise<unknown> };
const reportCache = new Map<string, CacheEntry>();
let reportCacheWeight = 0;
function dropCacheEntry(key: string, entry?: CacheEntry) {
  const current = reportCache.get(key);
  if (!current || (entry && current !== entry)) return;
  reportCache.delete(key);
  reportCacheWeight -= current.weight;
}
function trimReportCache(keep?: CacheEntry) {
  const now = Date.now();
  for (const [key, entry] of reportCache) if (entry.expires <= now) dropCacheEntry(key, entry);
  // Then evict oldest first until the entry count and retained members fit.
  for (const [key, entry] of reportCache) {
    if (reportCache.size <= REPORT_CACHE_MAX && reportCacheWeight <= REPORT_CACHE_MAX_WEIGHT) break;
    if (entry !== keep) dropCacheEntry(key, entry);
  }
}
function cachedRead<T>(
  ctx: CommandContext,
  key: string,
  useCache: boolean,
  load: () => Promise<T>,
  keep: (value: T) => boolean = () => true,
  // Retained size of a result in members, used to bound the cache.
  measure: (value: T) => number = () => 1,
): Promise<T> {
  const cacheKey = `${ctx.env.CLASHKING_API_BASE_URL}:${key}`;
  const hit = reportCache.get(cacheKey);
  if (useCache && hit && hit.expires > Date.now()) return hit.value as Promise<T>;
  const value = load();
  dropCacheEntry(cacheKey);
  const entry: CacheEntry = { expires: Date.now() + REPORT_CACHE_TTL_MS, weight: 0, value };
  reportCache.set(cacheKey, entry);
  trimReportCache(entry);
  value.then(
    (result) => {
      // Never keep a partial read, or one too large for the cache: the next click must try again.
      const weight = measure(result);
      if (!keep(result) || weight > REPORT_CACHE_MAX_WEIGHT) return dropCacheEntry(cacheKey, entry);
      if (reportCache.get(cacheKey) !== entry) return;
      entry.weight = weight;
      reportCacheWeight += weight;
      trimReportCache(entry);
    },
    // Never keep a failed read.
    () => dropCacheEntry(cacheKey, entry),
  );
  return value;
}
// Keep only the fields the report reads, so a large family does not fill the cache.
const slimPlayer = (player: Member): Member => ({
  tag: player.tag, name: player.name, townHallLevel: player.townHallLevel, role: player.role,
  trophies: player.trophies, builderBaseTrophies: player.builderBaseTrophies, versusTrophies: player.versusTrophies,
  expLevel: player.expLevel, donations: player.donations, donationsReceived: player.donationsReceived,
  warStars: player.warStars, attackWins: player.attackWins, defenseWins: player.defenseWins,
  clanCapitalContributions: player.clanCapitalContributions, leagueTier: player.leagueTier, league: player.league,
  heroes: player.heroes?.map((hero) => ({ level: hero.level })), clan: player.clan,
});
export function memberReportOptions(
  action: "compo" | "sorted",
): ApplicationCommandOption[] {
  return action==="sorted"?[{name:"limit",description:"Players per page (default 50)",type:OptionType.Integer,min_value:1,max_value:50}]:[];
}
export async function memberReport(ctx: CommandContext, scope: Scope) {
  const action = ctx.path[0],
    metric =
      stringOption(ctx, action === "compo" ? "type" : "sort_by") ?? "townhall",
    hall = 0,
    limit = action==="sorted"?Number(ctx.options.get("limit")?.value??50):50,
    // Only set by the Previous/Next buttons; it is not a slash command option.
    page = Number(ctx.options.get("__page")?.value ?? 0),
    // Set by the Next/Previous, sort and clan controls; a new command and Refresh read fresh data.
    useCache = ctx.options.get("__cached")?.value === true,
    order = metrics[metric]?.text ? "asc" : "desc";
  if (
    !Number.isInteger(page) ||
    page < 0 ||
    page > MAX_PAGE ||
    !["compo", "sorted"].includes(action ?? "") ||
    !(action === "compo" ? metric in groups && !(scope === "clan" && metric === "location") : metric in metrics) ||
    !Number.isInteger(hall) ||
    hall < 0 ||
    hall > 30 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50 ||
    !["asc", "desc"].includes(order)
  )
    throw new CommandInputError("Choose valid member report options.");
  const target =
    scope === "clan"
      ? normalizeTag(stringOption(ctx, "clan") ?? "", ctx.locale)
      : requireGuildId(ctx);
  const fullProfiles = action === "sorted" && !!metrics[metric]?.full;
  const loadReport = async () => {
    const refs =
      scope === "clan"
        ? [{ tag: target }]
        : await ctx.services.api.get<Array<{ tag: string }>>(
            `/v2/server/${target}/clans-basic`,
          );
    if (!refs.length) throw new CommandInputError("No family clans are linked to this server.");
    if (refs.length > 200)
      throw new CommandInputError("This report supports up to 200 linked clans.");
    const clans: Clan[] = [];
    let failedClans = 0,
      failedPlayers = 0;
    for (let i = 0; i < refs.length; i += 5) {
      const results = await Promise.allSettled(
        refs
          .slice(i, i + 5)
          .map((clan) =>
            ctx.services.api.get<Clan>(
              `/v2/bot/clash/clans/${encodeURIComponent(clan.tag)}`,
            ),
          ),
      );
      for (const result of results) {
        if (result.status === "fulfilled") clans.push(result.value);
        else failedClans++;
      }
    }
    const unique = new Map<string, Member>();
    for (const clan of clans)
      for (const member of clan.memberList) unique.set(member.tag, member);
    let loadedMembers = [...unique.values()];
    if (fullProfiles) {
      const loaded: Member[] = [];
      for (let i = 0; i < loadedMembers.length; i += 5) {
        const results = await Promise.allSettled(
          loadedMembers
            .slice(i, i + 5)
            .map((member) =>
              ctx.services.api.get<Member>(
                `/v2/bot/clash/players/${encodeURIComponent(member.tag)}`,
              ),
            ),
        );
        for (const result of results) {
          if (result.status === "fulfilled") loaded.push(result.value);
          else failedPlayers++;
        }
      }
      loadedMembers = loaded;
    }
    // The ranking location report needs each member's country. Fetch it here so it is
    // part of the cached snapshot instead of a second cache entry competing with it.
    const locations = new Map<string, string>();
    if (action === "compo" && metric === "location")
      for (let i = 0; i < loadedMembers.length; i += 100) {
        const tags = loadedMembers.slice(i, i + 100).map((member) => member.tag);
        const ranks = await ctx.services.api.post<{
          items: Array<{ tag: string; location?: { name: string } }>;
        }>("/v2/legends/ranks", { tags });
        for (const item of ranks.items)
          if (item.location?.name) locations.set(item.tag, item.location.name);
      }
    // Keep only what the report reads, so a large family stays small in memory.
    return {
      clans: clans.slice(0, 1).map((clan) => ({ name: clan.name, badgeUrls: clan.badgeUrls })),
      members: loadedMembers.map(slimPlayer),
      locations,
      failedClans,
      failedPlayers,
    };
  };
  const { clans, members: reportMembers, locations: countries, failedClans, failedPlayers: failedProfiles } = await cachedRead(
    ctx,
    `REPORT:${scope}:${target}:${fullProfiles ? "profiles" : "list"}:${action === "compo" && metric === "location" ? "locations" : "plain"}`,
    useCache,
    loadReport,
    // A report with missing clans or profiles must not be served again for 5 minutes.
    (report) => report.failedClans === 0 && report.failedPlayers === 0,
    // A location entry is a short string pair, far lighter than a member.
    (report) => report.members.length + Math.ceil(report.locations.size / 8) + 1,
  );
  const members = reportMembers.filter((member) => !hall || member.townHallLevel === hall);
  // Players without a value for the chosen statistic are added below, per render.
  let failedPlayers = failedProfiles;
  const emoji = await emojis(ctx),
    color = await serverEmbedColor(ctx);
  let rows: string[], label: string;
  if (action === "compo") {
    const buckets = new Map<string, number>();
    for (const member of members) {
      let key: string;
      if (metric === "townhall")
        key = String(member.townHallLevel ?? "Unknown");
      // The official API calls Elders "admin"; keep that wire value out of the UI.
      else if (metric === "role") key = ({ leader: "Leader", coLeader: "Co-Leader", admin: "Elder", elder: "Elder", member: "Member" } as Record<string,string>)[member.role ?? ""] ?? "Unknown";
      else if (metric === "league")
        key = member.leagueTier?.name ?? member.league?.name ?? "Unranked";
      else key = countries.get(member.tag) ?? "Unknown";
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
    rows = [...buckets]
      .sort((a, b) => {
        if (metric === "role") {
          const hierarchy = ["Leader", "Co-Leader", "Elder", "Member", "Unknown"];
          return hierarchy.indexOf(a[0]) - hierarchy.indexOf(b[0]);
        }
        const cmp = metric === "townhall"
          ? Number(a[0]) - Number(b[0])
          : a[1] - b[1];
        return (order === "asc" ? cmp : -cmp) || a[0].localeCompare(b[0]);
      })
      .map(([key, count]) => {
        const name = metric === "townhall" && key !== "Unknown"
          ? `TH${key}`
          : metric === "league" ? key.replace(/\s+League\b/giu, "") : key;
        const icon = metric === "townhall" && key !== "Unknown" ? emoji.get(Number(key)) : metric === "league" ? emoji.get(key) : "";
        const share = `${members.length ? ((count / members.length) * 100).toFixed(1) : "0.0"}%`;
        // Keep variable-width game icons outside the fixed-width data columns.
        return `${icon ? `${icon} ` : ""}\`${compactTableRow([{value:name,width:metric === "location" ? 20 : 13},String(count).padStart(3),share.padStart(6)],icon ? COMPACT_TABLE.iconColumns : 0)}\``;
      });
    label = groups[metric as keyof typeof groups];
  } else {
    const rule = metrics[metric]!;
    label = rule.label;
    const value = (member: Member) =>
      metric === "heroes"
        ? member.heroes?.reduce((sum, hero) => sum + hero.level, 0)
        : metric === "builder_trophies"
          ? (member.builderBaseTrophies ?? member.versusTrophies)
          : member[rule.key];
    const measured = members.flatMap((member) => {
      const raw = value(member);
      const measuredValue = metric === "role"
        ? ({ leader:"Leader",coLeader:"Co-Leader",admin:"Elder",elder:"Elder",member:"Member" } as Record<string,string>)[String(raw)] ?? "Unknown"
        : raw;
      return typeof measuredValue === "string" || typeof measuredValue === "number" && Number.isFinite(measuredValue)
        ? [{ member, value: measuredValue }]
        : [];
    });
    failedPlayers += members.length - measured.length;
    measured.sort((a,b)=>{
      // Ranked trophies reset between tiers, so compare the tier before its trophies.
      if (metric === "league_trophies") {
        const tierDifference=(b.member.leagueTier?.id??0)-(a.member.leagueTier?.id??0);
        if(tierDifference)return tierDifference;
      }
      const difference = typeof a.value === "number" && typeof b.value === "number"
        ? b.value-a.value : String(a.value).localeCompare(String(b.value));
      return difference || a.member.name.localeCompare(b.member.name) || a.member.tag.localeCompare(b.member.tag);
    });
    const builderTiers=metric==="builder_trophies"?await builderLeagues():[];
    const format=(value:string|number)=>typeof value==="number"?value.toLocaleString("en",{useGrouping:!["league_trophies","builder_trophies"].includes(metric)}):value;
    const width=Math.max(1,...measured.map(row=>format(row.value).length));
    const metricIcons:Record<string,string>={league_trophies:"Legend I",builder_trophies:"builderRuby League I",experience:"xp",war_stars:"war_star",capital:"capital_gold"};
    rows = measured.map(({member,value},index)=>{
      const builderLeague=builderTiers.find(tier=>(member.builderBaseTrophies??member.versusTrophies??0)>=tier.trophy_start)?.name;
      const icon=metric==="league_trophies"?emoji.get(member.leagueTier?.name??member.league?.name??"Unranked"):
        metric==="builder_trophies"?emoji.get(`builder${builderLeague??""}`):emoji.get(metricIcons[metric]??member.townHallLevel??0);
      const content=compactTableRow([...(metric==="name"?[]:[format(value).padStart(width)]),{value:member.name,width:metric==="name"?20:15}],5+COMPACT_TABLE.iconColumns);
      return `\`${String(index+1).padStart(2)}\` ${icon} \`${content}\``;
    });
  }
  // Split the rows into pages of at most `limit` rows and 3600 description characters.
  const pages: string[][] = [[]];
  let pageChars = 0;
  for (const line of rows) {
    if (pages.at(-1)!.length && (pages.at(-1)!.length >= limit || pageChars + line.length + 1 > 3600)) {
      pages.push([]);
      pageChars = 0;
    }
    pages.at(-1)!.push(line);
    pageChars += line.length + 1;
  }
  const pageIndex = Math.min(page, pages.length - 1),
    pageRows = pages[pageIndex]!,
    shown = pageRows.length,
    firstRow = pages.slice(0, pageIndex).reduce((sum, rowsOnPage) => sum + rowsOnPage.length, 0),
    description = pageRows.join("\n"),
    noun = action === "compo" ? "groups" : "players",
    rangeText = pages.length > 1
      ? `Page ${pageIndex + 1}/${pages.length} | ${firstRow + 1}-${firstRow + shown}/${rows.length} ${noun} | `
      : action === "compo" ? "" : `${shown}/${rows.length} ${noun} | `,
    reportState = `ck:members:${scope}|${target}|${action}|${metric}|${hall}|${limit}|${order}`;
  const title = `${scope === "family" ? "Family" : (clans[0]?.name ?? "Clan")} (${label})`;
  const footer = `${rangeText}${members.length} members${failedClans ? ` | ${failedClans} clans unavailable` : ""}${failedPlayers ? ` | ${failedPlayers} profiles/stats unavailable` : ""}${metric === "location" ? " | Public ranking location only" : ""}`;
  const icon = emoji.component("refresh");
  const response = legacyMessage({
    allowed_mentions: { parse: [] },
    embeds: [
      {
        ...(scope === "clan"
          ? { author: { name: title, ...(clans[0]?.badgeUrls?.small ? { icon_url: clans[0].badgeUrls.small } : {}) } }
          : { title }),
        color,
        description: description || (failedClans || failedPlayers ? "Member data is unavailable. Try again." : "No members match these filters."),
        footer: { text: footer },
      },
    ],
    components: [
      actionRow({
        type: 3,
        custom_id: `${reportState}|0|type`,
        placeholder: action === "compo" ? "Composition type" : "Sort by",
        options: action === "compo"
          ? Object.entries(groups).filter(([value])=>scope==="family"||value!=="location").map(([value,label])=>({label,value,default:value===metric}))
          : Object.entries(metrics).map(([value,rule])=>{
            const icons:Record<string,string|number>={townhall:18,name:18,tag:18,role:18,league_trophies:"Legend I",builder_trophies:"builderRuby League I",experience:"xp",war_stars:"war_star",capital:"capital_gold",heroes:"Barbarian King"};
            const icon=emoji.component(icons[value]!);
            return {label:rule.label,value,default:value===metric,...(icon?{emoji:icon}:{})};
          }),
      }),
      actionRow(
        ...(pages.length > 1
          ? [{ type: 2 as const, style: 2 as const, label: "Previous", disabled: pageIndex === 0, custom_id: `${reportState}|${pageIndex - 1}` }]
          : []),
        {
          type: 2,
          style: 2,
          emoji: icon ?? { name: "↻" },
          custom_id: `${reportState}|${pageIndex}|refresh`,
        },
        ...(pages.length > 1
          ? [{ type: 2 as const, style: 2 as const, label: "Next", disabled: pageIndex === pages.length - 1, custom_id: `${reportState}|${pageIndex + 1}` }]
          : []),
      ),
    ],
  });
  return scope === "clan" ? withClanSelector(ctx, response) : response;
}
export async function dispatchMemberReport(
  ctx: CommandContext,
  waitUntil?: (promise: Promise<unknown>) => void,
) {
  const parts = (ctx.interaction.data?.custom_id ?? "")
    .slice("ck:members:".length)
    .split("|");
  const changingType = parts.at(-1) === "type";
  if (changingType) parts.pop();
  // The Refresh button, and refresh buttons on messages sent before paging (7 parts), read fresh data.
  const refreshing = !changingType && parts.at(-1) === "refresh";
  if (refreshing) parts.pop();
  const fresh = refreshing || (!changingType && parts.length === 7);
  // Messages sent before pagination carry 7 parts and are treated as page 0.
  const [scope, target, action, storedMetric, hall, limit, order, storedPage] = parts;
  const page = changingType ? 0 : Number(storedPage ?? 0);
  const metric = changingType ? ctx.interaction.data?.values?.[0] : storedMetric;
  if (
    (parts.length !== 7 && parts.length !== 8) ||
    !Number.isInteger(page) ||
    page < 0 ||
    page > MAX_PAGE ||
    (changingType && (!["compo","sorted"].includes(action??"") || ctx.interaction.data?.values?.length !== 1 || !metric || !(metric in (action==="compo"?groups:metrics)))) ||
    !["clan", "family"].includes(scope ?? "") ||
    (scope === "family" && target !== ctx.interaction.guild_id)
  )
    throw new CommandInputError("Invalid member report.");
  const options = new Map(ctx.options);
  for (const [name, value] of [
    ["clan", target],
    [action === "compo" ? "type" : "sort_by", metric],
    ["sort_order", order],
  ] as const)
    options.set(name, { name, type: OptionType.String, value });
  options.set("townhall", {
    name: "townhall",
    type: OptionType.Integer,
    value: Number(hall),
  });
  options.set("limit", {
    name: "limit",
    type: OptionType.Integer,
    value: Number(limit),
  });
  options.set("__page", { name: "__page", type: OptionType.Integer, value: page });
  options.set("__cached", { name: "__cached", type: OptionType.Boolean, value: !fresh });
  const run = memberReport(
    { ...ctx, path: [action!], options },
    scope as Scope,
  );
  if (!waitUntil) return run;
  waitUntil(
    run
      .then((reply) =>
        editOriginalInteractionResponse(ctx.services.discordRest,ctx.interaction.token,reply.data ?? {}),
      )
      .catch((error) =>
        sendInteractionError(ctx,error),
      ),
  );
  return { type: InteractionResponseType.DeferredUpdateMessage };
}
