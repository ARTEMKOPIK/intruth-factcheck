// Session logging and standalone HTML report export.
// Loaded after overlay.js — exposes logVerdict(), startSession(), stopSession(), exportPDF() as globals.

const sessionLog = [];
let sessionStartTime = null;

function logVerdict(result) {
  sessionLog.push({
    timestamp: new Date().toISOString(),
    secondsElapsed: sessionStartTime ? Math.round((Date.now() - sessionStartTime) / 1000) : 0,
    claim: result.claim,
    verdict: result.verdict,
    confidence: result.confidence,
    explanation: result.explanation,
    speakerConfidence: result.speaker_confidence,
    speakerExplanation: result.speaker_confidence_explanation,
    speakerName: result.speaker || null,
    sources: result.sources ?? [],
  });
}

function startSession() {
  sessionLog.length = 0;
  sessionStartTime = Date.now();
}

function stopSession() {
  sessionStartTime = null;
}

function exportPDF() {
  if (!sessionLog.length) {
    alert('No verified claims are available to export yet.');
    return;
  }

  const pageTitle = document.title || 'Fact-check session';
  const exportDate = new Date();
  const reportId = exportDate.getTime().toString(36).toUpperCase();

  const verdictMeta = {
    TRUE: { label: 'True', color: '#159b67', tint: '#e7f8f1' },
    'SUBSTANTIALLY TRUE': { label: 'Substantially true', color: '#0f9f98', tint: '#e7f8f7' },
    FALSE: { label: 'False', color: '#e34f62', tint: '#fff0f2' },
    MISLEADING: { label: 'Misleading', color: '#c98916', tint: '#fff7e6' },
    UNVERIFIABLE: { label: 'Unverifiable', color: '#667085', tint: '#f1f3f6' },
  };

  const formatElapsed = secondsElapsed => {
    const hours = Math.floor(secondsElapsed / 3600);
    const minutes = Math.floor((secondsElapsed % 3600) / 60);
    const seconds = secondsElapsed % 60;
    if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  };

  const speakerGroups = {};
  const speakerOrder = [];
  sessionLog.forEach((entry, index) => {
    const rawSpeaker = entry.speakerName;
    const speaker = rawSpeaker && !rawSpeaker.match(/^Speaker\s*\d+$/i) && rawSpeaker !== 'Other'
      ? rawSpeaker
      : 'Unknown speaker';
    if (!speakerGroups[speaker]) {
      speakerGroups[speaker] = [];
      speakerOrder.push(speaker);
    }
    speakerGroups[speaker].push({ entry, index });
  });

  const speakerColors = ['#6d5df5', '#1677d2', '#d14f7c', '#159b67', '#c98916', '#7b52c8'];
  const claimsHTML = speakerOrder.map((speaker, speakerIndex) => {
    const speakerColor = speakerColors[speakerIndex % speakerColors.length];
    const entries = speakerGroups[speaker];

    const cards = entries.map(({ entry, index }) => {
      const meta = verdictMeta[entry.verdict] || verdictMeta.UNVERIFIABLE;
      const sourceItems = entry.sources.map((source, sourceIndex) => {
        const value = String(source || '').trim();
        if (!value) return '';
        if (/^https?:\/\//i.test(value)) {
          return `<a href="${escapeHtml(value)}" target="_blank" rel="noopener">Source ${sourceIndex + 1}<span>↗</span></a>`;
        }
        return `<span class="source-text">${escapeHtml(value)}</span>`;
      }).join('');
      const sources = sourceItems
        ? `<div class="sources"><span class="micro-label">Evidence links</span><div class="source-list">${sourceItems}</div></div>`
        : '<div class="no-sources">No external source links were attached to this verdict.</div>';

      const speakerAnalysis = entry.speakerExplanation
        ? `<div class="speaker-analysis"><span class="micro-label">Speaker conviction · ${escapeHtml(entry.speakerConfidence || 'N/A')}</span><p>${escapeHtml(entry.speakerExplanation)}</p></div>`
        : `<div class="speaker-analysis"><span class="micro-label">Speaker conviction</span><p>${escapeHtml(entry.speakerConfidence || 'N/A')}</p></div>`;

      return `<article class="claim-card" style="--verdict:${meta.color};--verdict-tint:${meta.tint}">
        <div class="claim-topline">
          <span class="claim-index">${String(index + 1).padStart(2, '0')}</span>
          <span class="verdict-pill"><i></i>${escapeHtml(meta.label)}</span>
          <span class="confidence-pill">${escapeHtml(entry.confidence || 'N/A')} confidence</span>
          <span class="timestamp">
            <svg viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="6.5"/><path d="M9 5.5V9l2.5 1.5"/></svg>
            ${escapeHtml(formatElapsed(entry.secondsElapsed))}
          </span>
        </div>
        <blockquote>${escapeHtml(entry.claim)}</blockquote>
        <div class="analysis"><span class="micro-label">Evidence analysis</span><p>${escapeHtml(entry.explanation)}</p></div>
        ${speakerAnalysis}
        ${sources}
      </article>`;
    }).join('');

    return `<section class="speaker-section">
      <div class="speaker-heading">
        <span class="speaker-avatar" style="--speaker:${speakerColor}">${escapeHtml(speaker.charAt(0).toUpperCase())}</span>
        <div><span class="micro-label">Speaker</span><h2>${escapeHtml(speaker)}</h2></div>
        <span class="speaker-count">${entries.length} claim${entries.length === 1 ? '' : 's'}</span>
      </div>
      <div class="claim-list">${cards}</div>
    </section>`;
  }).join('');

  const summary = [
    ['TRUE', 'true'],
    ['SUBSTANTIALLY TRUE', 'subtrue'],
    ['FALSE', 'false'],
    ['MISLEADING', 'misleading'],
    ['UNVERIFIABLE', 'unverifiable'],
  ].map(([verdict, className]) => {
    const count = sessionLog.filter(entry => entry.verdict === verdict).length;
    return `<div class="summary-card ${className}"><span class="summary-dot"></span><strong>${count}</strong><span>${verdictMeta[verdict].label}</span></div>`;
  }).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>InTruth Fact-check Report</title>
  <style>
    :root { color-scheme: light; --ink:#111827; --muted:#667085; --line:#e5e9f0; --paper:#fff; --canvas:#eef2f7; --brand:#6d5df5; }
    * { box-sizing:border-box; }
    html { background:var(--canvas); }
    body { margin:0; color:var(--ink); background:var(--canvas); font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; font-size:13px; line-height:1.55; -webkit-font-smoothing:antialiased; }
    a { color:inherit; }
    .report { width:min(940px,calc(100% - 32px)); margin:32px auto; overflow:hidden; border:1px solid rgba(15,23,42,.08); border-radius:28px; background:var(--paper); box-shadow:0 28px 80px rgba(15,23,42,.12); }
    .hero { position:relative; padding:34px 36px 31px; overflow:hidden; color:#fff; background:radial-gradient(circle at 90% 0,rgba(34,211,238,.22),transparent 34%),linear-gradient(125deg,#11172a,#24224e 55%,#303884); }
    .hero::after { position:absolute; inset:0; pointer-events:none; content:""; opacity:.15; background-image:linear-gradient(rgba(255,255,255,.06) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.06) 1px,transparent 1px); background-size:34px 34px; mask-image:linear-gradient(to right,transparent,black); }
    .brand-row,.brand,.hero-meta,.claim-topline,.speaker-heading,.source-list { display:flex; align-items:center; }
    .brand-row { position:relative; z-index:1; justify-content:space-between; gap:20px; }
    .brand { gap:11px; }
    .brand-mark { display:grid; width:42px; height:42px; place-items:center; border:1px solid rgba(255,255,255,.13); border-radius:13px; background:linear-gradient(145deg,rgba(139,92,246,.65),rgba(34,211,238,.28)); box-shadow:0 12px 28px rgba(0,0,0,.22); }
    .brand-mark svg { width:26px; height:26px; }
    .brand-mark .shield { fill:#8b78ff; }
    .brand-mark .check { fill:none; stroke:#fff; stroke-width:2.2; stroke-linecap:round; stroke-linejoin:round; }
    .brand-copy { display:flex; flex-direction:column; gap:1px; }
    .brand-copy strong { font-size:16px; letter-spacing:-.03em; }
    .brand-copy span { color:rgba(255,255,255,.57); font-size:10px; }
    .report-id { padding:6px 9px; border:1px solid rgba(255,255,255,.12); border-radius:8px; color:rgba(255,255,255,.55); background:rgba(255,255,255,.045); font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:9px; letter-spacing:.05em; }
    .hero-copy { position:relative; z-index:1; max-width:670px; margin-top:39px; }
    .eyebrow,.micro-label { font-size:9px; font-weight:750; letter-spacing:.1em; text-transform:uppercase; }
    .eyebrow { color:#a8a0ff; }
    .hero h1 { margin:8px 0 10px; font-size:32px; line-height:1.08; letter-spacing:-.045em; }
    .hero-description { max-width:650px; margin:0; color:rgba(255,255,255,.62); font-size:12px; line-height:1.55; }
    .hero-meta { position:relative; z-index:1; gap:8px; margin-top:25px; flex-wrap:wrap; }
    .hero-meta span { display:inline-flex; align-items:center; gap:6px; padding:6px 9px; border:1px solid rgba(255,255,255,.1); border-radius:999px; color:rgba(255,255,255,.7); background:rgba(255,255,255,.045); font-size:9px; }
    .content { padding:30px 36px 38px; }
    .section-intro { display:flex; align-items:flex-end; justify-content:space-between; gap:20px; margin-bottom:15px; }
    .section-intro h2 { margin:4px 0 0; font-size:19px; letter-spacing:-.03em; }
    .section-intro p { max-width:390px; margin:0; color:var(--muted); font-size:10px; text-align:right; }
    .micro-label { color:#8a94a6; }
    .summary-grid { display:grid; grid-template-columns:repeat(5,1fr); gap:9px; margin-bottom:29px; }
    .summary-card { --status:#667085; display:grid; grid-template-columns:auto 1fr; column-gap:7px; min-height:80px; align-content:center; padding:13px; border:1px solid var(--line); border-radius:15px; background:#fafbfc; }
    .summary-card.true { --status:#159b67; } .summary-card.subtrue { --status:#0f9f98; } .summary-card.false { --status:#e34f62; } .summary-card.misleading { --status:#c98916; }
    .summary-dot { width:7px; height:7px; border-radius:50%; background:var(--status); box-shadow:0 0 0 4px color-mix(in srgb,var(--status) 12%,transparent); }
    .summary-card strong { grid-column:2; grid-row:1 / span 2; align-self:center; color:var(--status); font-size:25px; line-height:1; font-variant-numeric:tabular-nums; text-align:right; }
    .summary-card > span:last-child { grid-column:1 / -1; margin-top:7px; color:#7b8495; font-size:8px; font-weight:650; }
    .speaker-section { margin-top:27px; }
    .speaker-heading { gap:11px; padding-bottom:10px; border-bottom:1px solid var(--line); }
    .speaker-avatar { display:grid; width:36px; height:36px; place-items:center; flex:0 0 auto; border-radius:11px; color:var(--speaker); background:color-mix(in srgb,var(--speaker) 11%,white); font-size:13px; font-weight:750; }
    .speaker-heading > div { display:flex; min-width:0; flex-direction:column; gap:0; }
    .speaker-heading h2 { margin:0; font-size:14px; letter-spacing:-.02em; }
    .speaker-count { margin-left:auto; padding:5px 8px; border:1px solid var(--line); border-radius:999px; color:#7a8495; background:#fafbfc; font-size:8px; font-weight:650; }
    .claim-list { display:flex; flex-direction:column; gap:11px; margin-top:11px; }
    .claim-card { position:relative; padding:16px 17px 17px; overflow:hidden; border:1px solid color-mix(in srgb,var(--verdict) 17%,var(--line)); border-radius:17px; background:linear-gradient(150deg,var(--verdict-tint),#fff 38%); page-break-inside:avoid; }
    .claim-card::before { position:absolute; top:15px; bottom:15px; left:0; width:3px; border-radius:0 4px 4px 0; background:var(--verdict); content:""; }
    .claim-topline { gap:7px; }
    .claim-index { color:#a0a8b6; font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:8px; }
    .verdict-pill { display:inline-flex; align-items:center; gap:5px; padding:4px 7px; border:1px solid color-mix(in srgb,var(--verdict) 22%,transparent); border-radius:7px; color:var(--verdict); background:color-mix(in srgb,var(--verdict) 8%,white); font-size:7px; font-weight:780; letter-spacing:.05em; text-transform:uppercase; }
    .verdict-pill i { width:4px; height:4px; border-radius:50%; background:currentColor; }
    .confidence-pill { color:#8b94a4; font-size:8px; font-weight:600; }
    .timestamp { display:inline-flex; align-items:center; gap:4px; margin-left:auto; color:#8b94a4; font-family:ui-monospace,SFMono-Regular,Consolas,monospace; font-size:8px; }
    .timestamp svg { width:11px; height:11px; fill:none; stroke:currentColor; stroke-width:1.5; stroke-linecap:round; stroke-linejoin:round; }
    blockquote { position:relative; margin:15px 0 12px; padding-left:15px; color:#1d2939; font-size:14px; font-weight:650; line-height:1.48; letter-spacing:-.015em; }
    blockquote::before { position:absolute; top:-8px; left:0; color:color-mix(in srgb,var(--verdict) 60%,white); content:"“"; font-family:Georgia,serif; font-size:28px; line-height:1; }
    .analysis,.speaker-analysis { padding:10px 11px; border:1px solid #e9ecf1; border-radius:11px; background:rgba(255,255,255,.76); }
    .analysis p,.speaker-analysis p { margin:4px 0 0; color:#596477; font-size:10px; line-height:1.55; }
    .speaker-analysis { margin-top:7px; background:rgba(248,249,251,.82); }
    .sources { display:flex; gap:8px; margin-top:10px; flex-direction:column; }
    .source-list { gap:6px; flex-wrap:wrap; }
    .source-list a { display:inline-flex; align-items:center; gap:4px; padding:5px 8px; border:1px solid #cdebf0; border-radius:8px; color:#11778a; background:#f1fbfc; font-size:8px; font-weight:650; text-decoration:none; }
    .source-list a:hover { border-color:#9ddce6; background:#e7f8fa; }
    .source-list a span { opacity:.6; }
    .source-text { display:inline-flex; align-items:center; padding:5px 8px; border:1px solid #e0e4ea; border-radius:8px; color:#7a8495; background:#f8f9fb; font-size:8px; }
    .no-sources { margin-top:10px; padding:8px 10px; border:1px dashed #dce1e8; border-radius:9px; color:#98a2b3; font-size:8px; }
    .disclaimer { display:flex; align-items:flex-start; gap:9px; margin-top:30px; padding:13px 14px; border:1px solid #e4e7ec; border-radius:13px; color:#758094; background:#f8f9fb; font-size:9px; line-height:1.5; }
    .disclaimer svg { width:15px; height:15px; margin-top:1px; flex:0 0 auto; fill:none; stroke:#7c5cff; stroke-width:1.6; stroke-linecap:round; stroke-linejoin:round; }
    .report-footer { display:flex; align-items:center; justify-content:space-between; gap:20px; padding:16px 36px; border-top:1px solid var(--line); color:#98a2b3; background:#fafbfc; font-size:8px; }
    .report-footer strong { color:#667085; }
    @media (max-width:760px) { .report { width:min(100% - 16px,940px); margin:8px auto; border-radius:20px; } .hero,.content { padding-left:20px; padding-right:20px; } .summary-grid { grid-template-columns:repeat(2,1fr); } .section-intro { align-items:flex-start; flex-direction:column; } .section-intro p { text-align:left; } .claim-topline { align-items:flex-start; flex-wrap:wrap; } .timestamp { margin-left:0; } }
    @media print { @page { margin:13mm; } html,body { background:#fff; } .report { width:100%; margin:0; border:0; border-radius:0; box-shadow:none; } .hero { padding:24px; print-color-adjust:exact; -webkit-print-color-adjust:exact; } .content { padding:24px 0; } .report-footer { padding:14px 0; } .claim-card,.summary-card,.speaker-heading { print-color-adjust:exact; -webkit-print-color-adjust:exact; } .source-list a { color:#111; } }
  </style>
</head>
<body>
  <main class="report">
    <header class="hero">
      <div class="brand-row">
        <div class="brand">
          <span class="brand-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path class="shield" d="M12 2.5 20 5.7v6c0 4.9-3.2 8.7-8 10.5-4.8-1.8-8-5.6-8-10.5v-6L12 2.5Z"/><path class="check" d="m8 12 2.5 2.5L16.5 8.5"/></svg></span>
          <span class="brand-copy"><strong>InTruth</strong><span>Evidence-first live fact-checking</span></span>
        </div>
        <span class="report-id">REPORT · ${escapeHtml(reportId)}</span>
      </div>
      <div class="hero-copy">
        <span class="eyebrow">Session intelligence report</span>
        <h1>Fact-check summary</h1>
        <p class="hero-description">A structured record of check-worthy claims detected during “${escapeHtml(pageTitle)}”, with AI explanations and supporting links.</p>
      </div>
      <div class="hero-meta">
        <span>${escapeHtml(exportDate.toLocaleString())}</span>
        <span>${sessionLog.length} verified claim${sessionLog.length === 1 ? '' : 's'}</span>
        <span>${speakerOrder.length} speaker group${speakerOrder.length === 1 ? '' : 's'}</span>
      </div>
    </header>

    <div class="content">
      <div class="section-intro">
        <div><span class="micro-label">At a glance</span><h2>Verdict distribution</h2></div>
        <p>Counts summarize this session only. Confidence and verdict labels should be reviewed alongside the linked evidence.</p>
      </div>
      <section class="summary-grid" aria-label="Verdict summary">${summary}</section>
      ${claimsHTML}
      <div class="disclaimer">
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5"/><path d="M10 9v5M10 6.5h.01"/></svg>
        <span><strong>Important:</strong> InTruth is an AI-assisted research tool, not a definitive authority. Models, transcriptions and search snippets can be incomplete or wrong. Open the original sources before relying on any conclusion.</span>
      </div>
    </div>

    <footer class="report-footer"><span><strong>InTruth 2.0</strong> · Generated locally from your live session</span><span>${escapeHtml(pageTitle)}</span></footer>
  </main>
</body>
</html>`;

  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  const dateSlug = exportDate.toISOString().slice(0, 10);
  link.href = url;
  link.download = `intruth-report-${dateSlug}.html`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
