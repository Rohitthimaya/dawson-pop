/**
 * Deal-to-Delivery Agent — processor.js
 * RightMetric Automated Onboarding Agent
 *
 * Step 1: Load & parse HubSpot deal JSON
 * Step 2: Extract structured fields + reconstruct activity thread
 */

const fs = require("fs");
const { buildPrompt, INJECTION_PATTERNS, buildJudgePrompt } = require("./prompt");

// ─────────────────────────────────────────────────────────────────────────────
// STEP 1 — Load & parse HubSpot JSON
// ─────────────────────────────────────────────────────────────────────────────

function loadDeal(filePath) {
  console.log(`\nStep 1 — Loading deal data from: ${filePath}`);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Deal file not found: ${filePath}`);
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const data = JSON.parse(raw);

  if (!data.deal) {
    throw new Error("Invalid deal structure — missing top-level 'deal' key");
  }

  console.log(`  ✓ Loaded deal: ${data.deal.deal_id} | Stage: ${data.deal.deal_stage}`);
  return data;
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 2A — Safe field extractor
// Single config map — if HubSpot renames a field, update ONE line here
// ─────────────────────────────────────────────────────────────────────────────

// Maps our internal output key → path through the HubSpot JSON
const HUBSPOT_FIELD_MAP = {
  deal_id:        ["deal", "deal_id"],
  deal_stage:     ["deal", "deal_stage"],
  close_date:     ["deal", "close_date"],
  company_name:   ["deal", "company", "name"],
  company_id:     ["deal", "company", "company_id"],
  industry:       ["deal", "company", "industry"],
  contact_name:   ["deal", "primary_contact", "name"],
  contact_title:  ["deal", "primary_contact", "title"],
  contact_email:  ["deal", "primary_contact", "email"],
  budget:         ["deal", "key_fields", "budget_range"],
  kickoff:        ["deal", "key_fields", "target_kickoff"],
  delivery:       ["deal", "key_fields", "target_delivery"],
  region:         ["deal", "key_fields", "region_focus"],
  competitors:    ["deal", "key_fields", "priority_competitors"],
  internal_owner: ["deal", "key_fields", "internal_owner"],
  brief_sections: ["brief_requirements", "format_sections"],
  tone:           ["brief_requirements", "tone"],
};

// Safe deep getter — never crashes if a key is missing
// Returns null if any part of the path doesn't exist
function safeGet(obj, path) {
  return path.reduce((current, key) => {
    if (current === null || current === undefined) return null;
    return current[key] ?? null;
  }, obj);
}

function extractStructuredFields(data) {
  console.log("\nStep 2A — Extracting structured fields...");

  const extracted = {};
  const missing = [];

  for (const [outputKey, path] of Object.entries(HUBSPOT_FIELD_MAP)) {
    const value = safeGet(data, path);
    extracted[outputKey] = value;

    if (value === null) {
      missing.push(outputKey);
    }
  }

  if (missing.length > 0) {
    console.warn(`  ⚠ Missing fields (will be flagged in brief): ${missing.join(", ")}`);
  } else {
    console.log("  ✓ All structured fields extracted successfully");
  }

  console.log(`  → Company:     ${extracted.company_name} (${extracted.industry})`);
  console.log(`  → Contact:     ${extracted.contact_name}, ${extracted.contact_title}`);
  console.log(`  → Budget:      ${extracted.budget}`);
  console.log(`  → Kickoff:     ${extracted.kickoff} → Delivery: ${extracted.delivery}`);
  console.log(`  → Competitors: ${Array.isArray(extracted.competitors) ? extracted.competitors.join(", ") : extracted.competitors}`);

  return { extracted, missing };
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 2B — Reconstruct activity thread
// Fully dynamic — no hardcoded keys inside activities
// Whatever HubSpot sends, we capture it
// ─────────────────────────────────────────────────────────────────────────────

function formatActivity(activity) {
  const type = activity?.type ?? "UNKNOWN";
  const timestamp = activity?.timestamp ?? "NO_TIMESTAMP";
  const activityId = activity?.activity_id ?? "NO_ID";

  switch (type) {
    case "EMAIL": {
      const direction =
        activity.direction === "INBOUND"
          ? "CLIENT → RIGHTMETRIC"
          : "RIGHTMETRIC → CLIENT";

      const from = activity.from
        ? `${activity.from.name} <${activity.from.email}>`
        : "Unknown sender";

      const to = Array.isArray(activity.to)
        ? activity.to.map((t) => `${t.name} <${t.email}>`).join(", ")
        : "Unknown recipient";

      const cc =
        Array.isArray(activity.cc) && activity.cc.length > 0
          ? `\nCC: ${activity.cc.map((c) => `${c.name} <${c.email}>`).join(", ")}`
          : "";

      return [
        `[${activityId} | EMAIL | ${direction} | ${timestamp}]`,
        `From: ${from}`,
        `To: ${to}${cc}`,
        `Subject: ${activity.subject ?? "No subject"}`,
        `Body:\n${activity.body ?? "No body"}`,
      ].join("\n");
    }

    case "MEETING_NOTES": {
      const title = activity.meeting?.title ?? "Untitled meeting";
      const duration = activity.meeting?.duration_minutes ?? "Unknown";

      const attendees = Array.isArray(activity.meeting?.attendees)
        ? activity.meeting.attendees
            .map((a) => `${a.name} (${a.role ?? "Unknown role"})`)
            .join(", ")
        : "No attendees listed";

      return [
        `[${activityId} | MEETING NOTES | ${timestamp} | ${duration} min]`,
        `Title: ${title}`,
        `Attendees: ${attendees}`,
        `Notes:\n${activity.notes ?? activity.meeting?.notes ?? "No notes recorded"}`,
      ].join("\n");
    }

    case "CALL": {
      return [
        `[${activityId} | CALL | ${timestamp}]`,
        `Duration: ${activity.duration_seconds ?? "Unknown"} seconds`,
        `Notes: ${activity.body ?? "No call notes"}`,
      ].join("\n");
    }

    default: {
      // Unknown activity type — don't crash, capture everything raw
      console.warn(`  ⚠ Unknown activity type "${type}" (${activityId}) — capturing raw`);
      return [
        `[${activityId} | ${type} | ${timestamp}]`,
        `Raw content: ${JSON.stringify(activity, null, 2)}`,
      ].join("\n");
    }
  }
}

function buildActivityThread(data) {
  console.log("\nStep 2B — Reconstructing activity thread...");

  const activities = data.activities;

  if (!Array.isArray(activities) || activities.length === 0) {
    console.warn("  ⚠ No activities found in deal data");
    return { thread: "No activities recorded.", activityCount: 0, typeCounts: {} };
  }

  // Sort chronologically regardless of order in JSON
  const sorted = [...activities].sort(
    (a, b) => new Date(a.timestamp ?? 0) - new Date(b.timestamp ?? 0)
  );

  // Count activity types for logging
  const typeCounts = sorted.reduce((acc, activity) => {
    const type = activity?.type ?? "UNKNOWN";
    acc[type] = (acc[type] || 0) + 1;
    return acc;
  }, {});

  console.log(`  ✓ ${sorted.length} activities found:`);
  for (const [type, count] of Object.entries(typeCounts)) {
    console.log(`    → ${type}: ${count}`);
  }

  // Format each activity and join with separator
  const thread = sorted
    .map(formatActivity)
    .join("\n\n" + "─".repeat(60) + "\n\n");

  return { thread, activityCount: sorted.length, typeCounts };
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 2C — Prompt Injection Guard
// Patterns imported from prompt.js — single source of truth
// Scans activity thread before it touches the LLM
// Does NOT block the pipeline — flags and lets human review
// ─────────────────────────────────────────────────────────────────────────────

function sanitizeActivityThread(thread) {
  console.log("\nStep 2C — Scanning for prompt injection...");

  const flaggedPatterns = INJECTION_PATTERNS
    .filter(pattern => pattern.test(thread))
    .map(pattern => pattern.toString());

  if (flaggedPatterns.length > 0) {
    console.warn(`  ⚠ INJECTION WARNING — ${flaggedPatterns.length} suspicious pattern(s) detected`);
    console.warn(`  → Patterns: ${flaggedPatterns.join(", ")}`);
    console.warn(`  → Pipeline continues — brief flagged for human review`);
  } else {
    console.log("  ✓ No injection patterns detected");
  }

  return {
    injectionFlagged: flaggedPatterns.length > 0,
    flaggedPatterns,
    // We do NOT modify the thread — we tell the LLM to ignore attempts via prompt
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 4 — Call Claude API
// Sends prompt to Claude Sonnet, parses JSON response
// Retries once on JSON parse failure before throwing
// ─────────────────────────────────────────────────────────────────────────────

async function callClaudeAPI(prompt) {
  console.log("\nStep 4 — Calling Claude API...");

  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY environment variable is not set. Run: export ANTHROPIC_API_KEY=sk-ant-xxxxx");
  }

  const MODEL = "claude-sonnet-4-6";
  const MAX_TOKENS = 4000;
  const MAX_RETRIES = 2;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      console.log(`  → Attempt ${attempt}/${MAX_RETRIES} | Model: ${MODEL}`);

      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: MAX_TOKENS,
          messages: [{ role: "user", content: prompt }],
        }),
      });

      // Handle non-200 HTTP errors
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Claude API HTTP ${response.status}: ${errorText}`);
      }

      const data = await response.json();

      // Extract text content from response blocks
      const rawText = data.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");

      // Strip accidental markdown fences if model added them
      const cleaned = rawText
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/```\s*$/i, "")
        .trim();

      // Parse JSON — if this fails we retry
      const brief = JSON.parse(cleaned);

      console.log("  ✓ Claude API responded successfully");
      console.log(`  → Input tokens:  ${data.usage?.input_tokens ?? "unknown"}`);
      console.log(`  → Output tokens: ${data.usage?.output_tokens ?? "unknown"}`);
      console.log(`  → Stop reason:   ${data.stop_reason ?? "unknown"}`);

      return brief;

    } catch (err) {
      const isLastAttempt = attempt === MAX_RETRIES;

      if (isLastAttempt) {
        throw new Error(`Claude API failed after ${MAX_RETRIES} attempts: ${err.message}`);
      }

      console.warn(`  ⚠ Attempt ${attempt} failed: ${err.message}`);
      console.warn(`  → Retrying in 2 seconds...`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 5 — Validate Brief Output
// Checks all required sections are present and non-empty
// Does NOT crash the pipeline — flags issues for human review
// ─────────────────────────────────────────────────────────────────────────────

const REQUIRED_SECTIONS = [
  "header",
  "section_1_client_and_brand",
  "section_2_project_overview",
  "section_3_objectives",
  "section_4_research_questions",
  "section_6_project_timeline",
  "section_7_key_assumptions",
  "section_8_additional_information",
];

const REQUIRED_NESTED = {
  header:                         ["project_name", "client", "client_key_contact"],
  section_4_research_questions:   ["questions", "data_analysis_timeframe", "how_research_will_be_used", "deliverables", "competitor_scope", "channels"],
  section_6_project_timeline:     ["kickoff", "delivery"],
  section_7_key_assumptions:      ["out_of_scope"],
  section_8_additional_information: ["recommended_moves", "leadership_priorities"],
};

function isEmpty(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string" && value.trim() === "") return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

function validateBrief(brief) {
  console.log("\nStep 5 — Validating brief output...");

  const issues = [];

  // Check top level sections
  for (const section of REQUIRED_SECTIONS) {
    if (isEmpty(brief[section])) {
      issues.push(`Missing or empty top-level section: "${section}"`);
    }
  }

  // Check nested required fields
  for (const [section, fields] of Object.entries(REQUIRED_NESTED)) {
    if (!brief[section]) continue;
    for (const field of fields) {
      if (isEmpty(brief[section][field])) {
        issues.push(`Missing or empty nested field: "${section}.${field}"`);
      }
    }
  }

  // Check arrays have at least one item
  const arrayChecks = [
    ["section_3_objectives",                                      brief.section_3_objectives],
    ["section_4_research_questions.questions",                    brief.section_4_research_questions?.questions],
    ["section_4_research_questions.deliverables",                 brief.section_4_research_questions?.deliverables],
    ["section_4_research_questions.competitor_scope.must_have",   brief.section_4_research_questions?.competitor_scope?.must_have],
    ["section_4_research_questions.channels.primary",             brief.section_4_research_questions?.channels?.primary],
    ["section_7_key_assumptions.out_of_scope",                    brief.section_7_key_assumptions?.out_of_scope],
    ["section_8_additional_information.recommended_moves",        brief.section_8_additional_information?.recommended_moves],
    ["section_8_additional_information.leadership_priorities",    brief.section_8_additional_information?.leadership_priorities],
  ];

  for (const [label, arr] of arrayChecks) {
    if (!Array.isArray(arr) || arr.length === 0) {
      issues.push(`Array is empty or missing: "${label}"`);
    }
  }

  // Check recommended_moves has exactly 5
  const moves = brief.section_8_additional_information?.recommended_moves;
  if (Array.isArray(moves) && moves.length !== 5) {
    issues.push(`recommended_moves should have 5 items — found ${moves.length}`);
  }

  if (issues.length === 0) {
    console.log("  ✓ All sections present and valid");
  } else {
    console.warn(`  ⚠ ${issues.length} validation issue(s) found:`);
    issues.forEach(issue => console.warn(`    → ${issue}`));
  }

  return { valid: issues.length === 0, issues };
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 6 — Confidence Scoring (Hallucination Guard)
// Verifies key brief sections are grounded in source data
// Scores each section 0-100, flags overall brief if average drops below 80
// ─────────────────────────────────────────────────────────────────────────────

function scoreConfidence(brief, structured) {
  console.log("\nStep 6 — Running confidence scoring...");

  const scores = {};

  // ── header / client_overview ─────────────────────────────────────────────
  const overviewNameMatch = brief.header?.client
    ?.toLowerCase()
    .includes(structured.company_name?.toLowerCase());

  const overviewContactMatch = brief.header?.client_key_contact
    ?.toLowerCase()
    .includes(structured.contact_name?.toLowerCase());

  const overviewScore = [overviewNameMatch, overviewContactMatch]
    .filter(Boolean).length * 50;

  scores.client_overview = {
    score: overviewScore,
    note: overviewScore === 100
      ? "Company name and contact verified against source"
      : "Company name or contact may not match source data",
  };

  // ── competitor_scope ──────────────────────────────────────────────────────
  const sourceCompetitors = (structured.competitors ?? [])
    .map(c => c.toLowerCase());

  const briefMustHave = (brief.section_4_research_questions?.competitor_scope?.must_have ?? [])
    .map(c => c.toLowerCase());

  const competitorMatches = briefMustHave
    .filter(c => sourceCompetitors.some(s => s.includes(c) || c.includes(s)));

  const competitorScore = briefMustHave.length > 0
    ? Math.round((competitorMatches.length / briefMustHave.length) * 100)
    : 0;

  scores.competitor_scope = {
    score: competitorScore,
    note: competitorScore === 100
      ? "All must-have competitors verified against source"
      : `Only ${competitorMatches.length}/${briefMustHave.length} competitors matched source data`,
  };

  // ── timeline ─────────────────────────────────────────────────────────────
  const kickoffMatch = brief.section_6_project_timeline?.kickoff === structured.kickoff;
  const deliveryMatch = brief.section_6_project_timeline?.delivery === structured.delivery;
  const timelineScore = [kickoffMatch, deliveryMatch].filter(Boolean).length * 50;

  scores.timeline = {
    score: timelineScore,
    note: timelineScore === 100
      ? "Kickoff and delivery dates verified against source"
      : "One or more timeline dates do not match source data",
  };

  // ── budget ────────────────────────────────────────────────────────────────
  const sourceBudget = structured.budget ?? "";
  const budgetNumbers = sourceBudget.match(/\d+/g) ?? [];
  const briefAllSections = JSON.stringify(brief).toLowerCase();
  const budgetMatch = budgetNumbers.every(n => briefAllSections.includes(n));

  scores.budget = {
    score: budgetMatch ? 100 : 50,
    note: budgetMatch
      ? "Budget figures verified against source"
      : "Budget figures may not match source data — review manually",
  };

  // ── research_questions ────────────────────────────────────────────────────
  const questions = (brief.section_4_research_questions?.questions ?? []).join(" ").toLowerCase();
  const channelTerms = ["search", "youtube", "video", "social", "instagram", "tiktok"];
  const channelHits = channelTerms.filter(t => questions.includes(t)).length;
  const questionsScore = Math.min(100, Math.round((channelHits / 3) * 100));

  scores.primary_questions = {
    score: questionsScore,
    note: questionsScore >= 80
      ? "Research questions reference expected channels and topics"
      : "Research questions may be missing key channel or competitor references",
  };

  // ── strategic_notes ───────────────────────────────────────────────────────
  const moves = (brief.section_8_additional_information?.recommended_moves ?? []).join(" ").toLowerCase();
  const specificTerms = [
    structured.company_name?.toLowerCase(),
    "launch", "canada", "oat",
    ...sourceCompetitors,
  ].filter(Boolean);

  const specificHits = specificTerms.filter(t => moves.includes(t)).length;
  const strategicScore = Math.min(100, Math.round((specificHits / specificTerms.length) * 100));

  scores.strategic_notes = {
    score: strategicScore,
    note: strategicScore >= 80
      ? "Recommended moves appear specific and grounded in deal context"
      : "Recommended moves may be too generic — review for hallucination",
  };

  // ── overall ───────────────────────────────────────────────────────────────
  const sectionScores = Object.values(scores).map(s => s.score);
  const overall = Math.round(
    sectionScores.reduce((sum, s) => sum + s, 0) / sectionScores.length
  );

  const flag = overall < 80
    ? "⚠ BELOW THRESHOLD — brief should be reviewed before sending to client"
    : "✓ Above threshold — brief looks grounded and ready for internal review";

  // Log results
  console.log(`  → Overall confidence: ${overall}%`);
  for (const [section, result] of Object.entries(scores)) {
    const icon = result.score >= 80 ? "✓" : "⚠";
    console.log(`  ${icon} ${section}: ${result.score}% — ${result.note}`);
  }
  console.log(`  → ${flag}`);

  return { overall, sections: scores, flag };
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 7 — Build Basecamp Card
// Maps structured deal fields + generated brief into Basecamp card format
// This is the final deliverable the agent would POST to Basecamp API
// ─────────────────────────────────────────────────────────────────────────────

function buildBasecampCard(structured, brief, validation, confidence) {
  console.log("\nStep 7 — Building Basecamp card...");

  // Deliverables: simple 3-bullet format matching the Basecamp example
  const deliverables = [
    "Competitive digital marketing analysis",
    "Executive presentation deck",
    "Strategic insights summary",
  ];

  const card = {
    // ── Matches the Basecamp Card Example exactly ──────────────────────────
    project_name:    `${structured.company_name} – Competitive Intelligence Report`,
    client:          structured.company_name,
    primary_contact: structured.contact_name,
    internal_owner:  structured.internal_owner,
    budget:          structured.budget,
    timeline:        `Kickoff ${structured.kickoff} — Delivery ${structured.delivery}`,
    competitors:     Array.isArray(structured.competitors)
      ? structured.competitors.join(", ")
      : structured.competitors,
    deliverables,

    // ── Client Brief: the filled Research Brief Template ───────────────────
    client_brief: brief,

    // ── Agent metadata: audit trail ────────────────────────────────────────
    agent_meta: {
      generated_at:         new Date().toISOString(),
      pipeline_version:     "1.0.0",
      brief_valid:          validation.valid,
      confidence_score:     `${confidence.overall}%`,
      confidence_flag:      confidence.flag,
      requires_human_review: confidence.overall < 80 || !validation.valid,
      // judge_verdict and judge_score added after Step 8
    },
  };

  console.log("  ✓ Basecamp card built");
  console.log(`  → Project: ${card.project_name}`);
  console.log(`  → Client:  ${card.client}`);
  console.log(`  → Contact: ${card.primary_contact}`);
  console.log(`  → Owner:   ${card.internal_owner}`);
  console.log(`  → Budget:  ${card.budget}`);
  console.log(`  → Timeline: ${card.timeline}`);

  return card;
}

// ─────────────────────────────────────────────────────────────────────────────
// STEP 8 — LLM Judge (claude-opus-4-6)
// Compares original deal data against final Basecamp card
// Catches semantic errors, missing nuance, distorted facts
// Evidence required for every issue — no vague scores
// ─────────────────────────────────────────────────────────────────────────────

async function runLLMJudge(data, extracted, thread, basecampCard) {
  console.log("\nStep 8 — Running LLM Judge (claude-opus-4-6)...");

  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error("ANTHROPIC_API_KEY not set");
  }

  // Format structured fields for the judge
  const structuredSummary = Object.entries(extracted)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
    .join("\n");

  // Strip card to essential comparison fields only
  // Strip card to essential comparison fields — judge compares source vs card
  const cardForJudge = {
    project_name:    basecampCard.project_name,
    client:          basecampCard.client,
    primary_contact: basecampCard.primary_contact,
    internal_owner:  basecampCard.internal_owner,
    budget:          basecampCard.budget,
    timeline:        basecampCard.timeline,
    competitors:     basecampCard.competitors,
    deliverables:    basecampCard.deliverables,
    brief_summary: {
      client_and_brand:      basecampCard.client_brief?.section_1_client_and_brand,
      project_overview:      basecampCard.client_brief?.section_2_project_overview,
      objectives:            basecampCard.client_brief?.section_3_objectives,
      research_questions:    basecampCard.client_brief?.section_4_research_questions?.questions,
      competitor_scope:      basecampCard.client_brief?.section_4_research_questions?.competitor_scope,
      channels:              basecampCard.client_brief?.section_4_research_questions?.channels,
      how_research_used:     basecampCard.client_brief?.section_4_research_questions?.how_research_will_be_used,
      project_timeline:      basecampCard.client_brief?.section_6_project_timeline,
      key_assumptions:       basecampCard.client_brief?.section_7_key_assumptions,
      recommended_moves:     basecampCard.client_brief?.section_8_additional_information?.recommended_moves,
      leadership_priorities: basecampCard.client_brief?.section_8_additional_information?.leadership_priorities,
    },
  };

  // Build judge prompt from prompt.js — universal, dynamic per deal
  const judgePrompt = buildJudgePrompt(structuredSummary, thread, cardForJudge, extracted);

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
    },
    body: JSON.stringify({
      model: "claude-opus-4-6",
      max_tokens: 4000,
      messages: [{ role: "user", content: judgePrompt }],
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Judge API HTTP ${response.status}: ${errorText}`);
  }

  const data2 = await response.json();

  const rawText = data2.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");

  const cleaned = rawText
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  const judgment = JSON.parse(cleaned);

  // Log results
  const verdictIcon = {
    approved: "✅",
    needs_review: "⚠",
    failed: "❌",
  }[judgment.overall_verdict] ?? "?";

  console.log(`  ${verdictIcon} Overall score:   ${judgment.overall_score}/100`);
  console.log(`  → Verdict:        ${judgment.overall_verdict.toUpperCase()}`);
  console.log(`  → Summary:        ${judgment.summary}`);
  console.log(`  → Input tokens:   ${data2.usage?.input_tokens ?? "unknown"}`);
  console.log(`  → Output tokens:  ${data2.usage?.output_tokens ?? "unknown"}`);
  console.log("\n  Section breakdown:");

  for (const [section, result] of Object.entries(judgment.sections)) {
    const icon = result.verdict === "pass" ? "✓" : result.verdict === "flag" ? "⚠" : "❌";
    console.log(`  ${icon} ${section}: ${result.score}/100 — ${result.verdict.toUpperCase()}`);
    if (result.issues && result.issues.length > 0) {
      result.issues.forEach(issue => {
        console.log(`      Issue: ${issue.discrepancy}`);
        console.log(`      Impact: ${issue.impact}`);
      });
    }
  }

  return judgment;
}

async function run() {
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("  Deal-to-Delivery Agent — RightMetric");
  console.log("  Steps 1 → 8: Full Pipeline + LLM Judge");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");

  // Step 1 — Load
  const data = loadDeal("./hubspot_deal_D-10482.json");

  // Step 2A — Extract structured fields
  const { extracted, missing } = extractStructuredFields(data);

  // Step 2B — Build activity thread
  const { thread, activityCount, typeCounts } = buildActivityThread(data);

  // Step 2C — Injection guard
  const { injectionFlagged, flaggedPatterns } = sanitizeActivityThread(thread);

  // Step 3 — Build prompt (imported from prompt.js)
  console.log("\nStep 3 — Building LLM prompt...");
  const prompt = buildPrompt(extracted, thread, injectionFlagged, missing);
  console.log(`  ✓ Prompt built — ${prompt.length} characters`);
  console.log(`  → Security note: ${injectionFlagged ? "INCLUDED ⚠" : "not needed ✓"}`);
  console.log(`  → Missing fields: ${missing.length > 0 ? missing.join(", ") : "none"}`);

  fs.writeFileSync("./prompt_preview.txt", prompt);

  // Step 4 — Call Claude API
  const brief = await callClaudeAPI(prompt);

  // Step 5 — Validate
  const validation = validateBrief(brief);

  // Step 6 — Confidence scoring
  const confidence = scoreConfidence(brief, extracted);

  // Step 7 — Build Basecamp card
  const basecampCard = buildBasecampCard(extracted, brief, validation, confidence);

  // Step 8 — LLM Judge
  const judgment = await runLLMJudge(data, extracted, thread, basecampCard);

  // Inject judge results into agent_meta now that judgment is available
  basecampCard.agent_meta.judge_verdict = judgment.overall_verdict;
  basecampCard.agent_meta.judge_score = `${judgment.overall_score}/100`;
  basecampCard.agent_meta.requires_human_review =
    confidence.overall < 80 || !validation.valid || !judgment.passed;

  console.log(`  → Requires human review: ${basecampCard.agent_meta.requires_human_review ? "YES ⚠" : "NO ✓"}`);

  // Final output — everything packaged
  const output = {
    meta: {
      deal_id: extracted.deal_id,
      company: extracted.company_name,
      processed_at: new Date().toISOString(),
      pipeline_version: "1.0.0",
    },
    security: { injectionFlagged, flaggedPatterns },
    validation,
    confidence,
    judgment,
    basecamp_card: basecampCard,
    client_brief: brief,
  };

  fs.writeFileSync("./output.json", JSON.stringify(output, null, 2));

  console.log("\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━");
  console.log("✅ Pipeline complete — all 8 steps done");
  console.log(`   Brief valid:        ${validation.valid ? "YES ✓" : "NO ⚠"}`);
  console.log(`   Confidence score:   ${confidence.overall}%`);
  console.log(`   Judge verdict:      ${judgment.overall_verdict.toUpperCase()} (${judgment.overall_score}/100)`);
  console.log(`   Human review needed: ${!judgment.passed || confidence.overall < 80 ? "YES ⚠" : "NO ✓"}`);
  console.log("   output.json         — full pipeline output");
  console.log("   prompt_preview.txt  — LLM prompt sent");
  console.log("━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n");

  console.log("BASECAMP CARD PREVIEW:\n");
  const previewCard = { ...basecampCard, client_brief: "[see output.json for full brief]" };
  console.log(JSON.stringify(previewCard, null, 2));

  return output;
}

run().catch((err) => {
  console.error("\n❌ Pipeline failed:", err.message);
  process.exit(1);
});