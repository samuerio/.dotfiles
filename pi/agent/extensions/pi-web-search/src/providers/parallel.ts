import {
  fetchJson,
  hostnameFromUrl,
  MAX_RESPONSE_BYTES,
  normalizeIsoDate,
  ProviderError,
  TIMEOUTS,
  truncateSnippet,
} from "../provider-utils.js";
import type {
  ProviderSearchResponse,
  SearchCapability,
  SearchFreshness,
  SearchProvider,
  SearchProviderArgs,
  SearchResult,
} from "../types.js";

const PARALLEL_SEARCH_URL = "https://api.parallel.ai/v1/search";

const CAPABILITIES = new Set<SearchCapability>([
  "search",
  "content",
  "semantic",
  "freshness",
  "domainFilter",
  "resultDates",
]);

const FRESHNESS_DAYS: Record<SearchFreshness, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

type ParallelSearchResponse = {
  results: unknown[];
};

export function createParallelProvider(apiKey: string): SearchProvider {
  const trimmedApiKey = apiKey.trim();

  return {
    name: "parallel",
    capabilities: CAPABILITIES,
    async search(args: SearchProviderArgs): Promise<ProviderSearchResponse> {
      const sourcePolicy: Record<string, unknown> = {};
      if (args.domains?.length) {
        sourcePolicy.include_domains = args.domains;
      }
      if (args.freshness) {
        sourcePolicy.after_date = freshnessCutoff(args.freshness).toISOString().slice(0, 10);
      }

      const response = await fetchJson<ParallelSearchResponse>("parallel", PARALLEL_SEARCH_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": trimmedApiKey,
        },
        body: JSON.stringify({
          objective: args.query,
          search_queries: [args.query],
          mode: args.includeContent ? "advanced" : "fast",
          advanced_settings: {
            max_results: args.maxResults,
            ...(Object.keys(sourcePolicy).length > 0 ? { source_policy: sourcePolicy } : {}),
          },
        }),
        signal: args.signal,
        timeoutMs: args.includeContent ? TIMEOUTS.searchThoroughMs : TIMEOUTS.searchBasicMs,
        maxBytes: MAX_RESPONSE_BYTES.search,
        validate: validateSearchResponse,
      });

      return {
        results: normalizeResults(response.results, args),
        appliedFilters:
          args.freshness || args.domains?.length
            ? {
                freshness: args.freshness ? "native" : undefined,
                domains: args.domains?.length ? "native" : undefined,
              }
            : undefined,
      };
    },
  };
}

export default createParallelProvider;

function validateSearchResponse(value: unknown): ParallelSearchResponse {
  if (!isPlainObject(value) || !Array.isArray(value.results)) {
    throw new ProviderError({
      provider: "parallel",
      message: "Parallel returned unexpected response shape",
      transient: false,
    });
  }

  return { results: value.results };
}

function normalizeResults(
  results: unknown[],
  args: Pick<SearchProviderArgs, "includeContent" | "maxResults">,
): SearchResult[] {
  const normalized: SearchResult[] = [];

  for (const entry of results) {
    if (!isPlainObject(entry)) continue;

    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    if (!url) continue;

    const title = typeof entry.title === "string" && entry.title.trim() ? entry.title.trim() : url;
    const excerpts = Array.isArray(entry.excerpts)
      ? entry.excerpts.filter(
          (excerpt): excerpt is string => typeof excerpt === "string" && Boolean(excerpt.trim()),
        )
      : [];

    const searchResult: SearchResult = {
      title,
      url,
      snippet: truncateSnippet(excerpts[0] ?? "", 300),
    };

    const sourceDomain = hostnameFromUrl(url);
    if (sourceDomain) {
      searchResult.sourceDomain = sourceDomain;
    }

    const publishedAt = normalizeIsoDate(
      typeof entry.publish_date === "string" ? entry.publish_date : undefined,
    );
    if (publishedAt) {
      searchResult.publishedAt = publishedAt;
    }

    if (args.includeContent && excerpts.length > 0) {
      searchResult.content = excerpts.join("\n\n").trim();
    }

    normalized.push(searchResult);
    if (normalized.length >= args.maxResults) break;
  }

  return normalized;
}

function freshnessCutoff(freshness: SearchFreshness): Date {
  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - FRESHNESS_DAYS[freshness]);
  cutoff.setUTCHours(0, 0, 0, 0);
  return cutoff;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
