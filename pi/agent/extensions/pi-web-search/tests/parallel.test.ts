import { afterEach, describe, expect, it, vi } from "vitest";

import { createParallelProvider } from "../src/providers/parallel.js";

const SEARCH_RESPONSE = {
  search_id: "search_test",
  session_id: "session_test",
  results: [
    {
      url: "https://vitest.dev/guide/mocking",
      title: "Mocking | Vitest",
      publish_date: "2026-09-01",
      excerpts: [
        "Vitest provides utility functions to help you out.",
        "Use vi.mock to mock modules.",
      ],
    },
    {
      url: "https://example.com/vitest-mocking",
      title: null,
      publish_date: null,
      excerpts: ["An unrelated blog post."],
    },
  ],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestOf(fetchMock: ReturnType<typeof vi.spyOn>): {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const [input, init] = (fetchMock.mock.calls[0] ?? []) as [string, RequestInit];
  return {
    url: input,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(init.body as string) as Record<string, unknown>,
  };
}

describe("createParallelProvider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the Search API with native filters when an API key is set", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(jsonResponse(SEARCH_RESPONSE));

    const provider = createParallelProvider("parallel-test");
    const response = await provider.search({
      query: "vitest mocking",
      maxResults: 3,
      includeContent: true,
      freshness: "week",
      domains: ["vitest.dev"],
      signal: new AbortController().signal,
    });

    const request = requestOf(fetchMock);
    expect(request.url).toBe("https://api.parallel.ai/v1/search");
    expect(request.headers["x-api-key"]).toBe("parallel-test");
    expect(request.body).toMatchObject({
      mode: "advanced",
      advanced_settings: {
        max_results: 3,
        source_policy: {
          include_domains: ["vitest.dev"],
          after_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        },
      },
    });
    expect(provider.capabilities.has("domainFilter")).toBe(true);
    expect(response.appliedFilters).toEqual({ freshness: "native", domains: "native" });
  });
});
