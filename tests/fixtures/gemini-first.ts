import type { GeminiBusinessResult } from "@/lib/gemini-classification";

export interface MockInput {
  companyId: string;
  originalUrl: string;
  incompleteCoverage: boolean;
  sources: Array<{ sourceId: string; pageTitle: string; snippets: string[] }>;
}

export function decodeGeminiInputs(init?: RequestInit): MockInput[] {
  const request = JSON.parse(String(init?.body));
  const prompt: string = request.contents[0].parts[0].text;
  const start = prompt.lastIndexOf("<untrusted_webpage_data>\n");
  const end = prompt.lastIndexOf("\n</untrusted_webpage_data>");
  return JSON.parse(prompt.slice(start + "<untrusted_webpage_data>\n".length, end));
}

export function mockAssessment(input: MockInput, options: {
  quote?: string; decision?: GeminiBusinessResult["decision"]; score?: number | null;
  name?: string | null; organiser?: string; type?: string;
} = {}): GeminiBusinessResult {
  const decision = options.decision || "CONFIRMED_ORGANISER";
  const ownsEvents = decision === "CONFIRMED_ORGANISER";
  const source = input.sources[0];
  const quote = options.quote || source.snippets[0] || source.pageTitle;
  const citation = { sourceId: source.sourceId, evidenceQuote: quote };
  return {
    companyId: input.companyId, companyName: options.name === undefined ? source.pageTitle || null : options.name,
    organiserName: options.organiser || null,
    decision, relevanceScore: options.score !== undefined ? options.score : ownsEvents ? 90 : decision === "NEEDS_REVIEW" ? 60 : decision === "NOT_ORGANISER" ? 15 : null,
    confidence: "high", ownsEvents: ownsEvents ? true : decision === "NOT_ORGANISER" ? false : null,
    businessType: options.type || (ownsEvents ? "Trade event owner" : "Professional services"),
    targetMarketFit: ownsEvents ? "relevant" : decision === "NOT_ORGANISER" ? "irrelevant" : "uncertain",
    alsoProvidesServices: null, decisionReason: "Synthetic assessment for the classification regression fixture.",
    ownedEvents: ownsEvents ? [{ ...citation, name: null, role: "organiser", eventType: "Trade show", date: null, venue: null }] : [],
    evidence: decision === "INSUFFICIENT_EVIDENCE" ? [] : [citation],
  };
}

export function mockGeminiResponse(results: unknown[], status = 200) {
  if (status !== 200) return Response.json({}, { status });
  return Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ results }) }] } }],
    usageMetadata: { promptTokenCount: 121, candidatesTokenCount: 31 },
  });
}

