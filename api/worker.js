// Brainchild Worker: the main script of the site Worker (see wrangler.jsonc).
// Requests to /api/* come here first; everything else is a static file from site/.
// Bindings: DB -> D1 "brainchild-db", BUILDS -> R2 "brainchild-builds", ASSETS -> site/
// Secrets (set in the Cloudflare dashboard): GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
//
// Routes:
//   GET  /api/health, /api/projects, /api/projects/<id>   public, cached for 60s
//   GET  /api/auth/login, /api/auth/callback              GitHub sign-in (auth.js); with no provider, login goes to signin.html
//   GET  /api/auth/gitlab/login, /api/auth/gitlab/callback   GitLab.com sign-in (auth.js); ?link=1 links it to the signed-in account
//   GET  /api/my/identities, POST /api/my/identities/<github|gitlab>/unlink, POST /api/my/profile   linked sign-ins (identities.js)
//   POST /api/auth/logout
//   GET  /api/me                                          who is signed in
//   GET  /api/repos/<owner>/<repo>/access                 repo ownership check (github.js)
//   GET  /api/my/repos[?host=gitlab]                      the signed-in user's public repos on GitHub or GitLab.com (listings.js)
//   GET  /api/listing-info?host=&repo=                    what the listing form needs about one repo, on any host
//   POST /api/verify-code { url }                         a code to commit to brainchild-verify.txt (self-hosted GitLab)
//   GET  /api/repos/<owner>/<repo>/listing-info           ownership, license and agent file for the listing form
//   POST /api/projects                                    publish a listing (dry_run: true only previews it)
//   POST /api/projects/<id>/edit                          the maintainer edits the page
//   POST /api/projects/<id>/adopt                         take a project on
//   GET  /api/projects/<id>/license                       public license record, cached for 60s
//   GET  /api/projects/<id>/packet.md                     the handoff packet as a Markdown download, cached for 60s
//   GET  /api/license-text/<fingerprint>                  the stored copy of a license file
//   GET/POST /api/projects/<id>/comments                  discussion (community.js)
//   POST /api/comments/<id>/like | pin | delete
//   POST /api/reports                                     report a project or a comment
//   GET  /api/mod/reports, POST /api/mod/reports/<id>/resolve, POST /api/mod/actions/<id>/appeal   moderators only
//   GET  /api/my/notices, POST /api/my/notices/<id>/appeal
//   POST /api/projects/<id>/screenshots, POST /api/screenshots/<id>/delete|cover   maintainer only (screenshots.js)
//   GET  /api/projects/<id>/screenshots                   the maintainer's held (not yet approved) screenshots
//   GET  /api/screenshots/<id>                            public image (never a held one)
//   GET  /api/screenshots/<id>/held                       a held image, for its uploader, the maintainer and moderators
//   POST /api/mod/screenshots/<id>/approve|reject         moderators only
//   POST /api/projects/<id>/builds, PUT .../builds/<build>/files?path=, POST .../builds/<build>/activate,
//   POST /api/projects/<id>/builds/rollback | remove      hosted browser build, maintainer only (builds.js)
//   GET  /api/report-form, POST /api/outside-reports      reports from people who aren't signed in (outside.js)
//   POST /api/mod/outside/<id>/resolve                    moderators only
//   GET  /api/relay[?month=], POST /api/relay/enter | withdraw | rank   Relay rounds (relay.js)
//   POST /api/relay/tasks, /api/relay/tasks/<id>/remove | claim | unclaim   the winner's task board (relay-board.js)
//   POST /api/relay/contributions, /api/relay/contributions/<id>/withdraw | flag   pull requests for the winner
//   POST /api/mod/relay-flags/<id>/resolve                moderators only
//   POST /api/mod/projects/<id>/rating                    a moderator changes a listing's rating, moderators only
//   GET  /api/mod/merge?from=&into=, POST /api/mod/merge  merging two accounts of one person (merge.js), moderators only
//   POST /api/relay/badges                                the maintainer's awards (relay-badges.js)
//   GET  /api/users/<handle>                              a person's public page, cached for 60s
//   GET  /api/posts, /api/posts/<slug>                    published blog posts, cached for 60s (posts.js)
//   POST /api/pitches                                     a member pitches a post
//   GET  /api/mod/posts, POST /api/mod/posts, /api/mod/posts/<id>/publish|unpublish|delete,
//        /api/mod/pitches/<id>/draft|decline, /api/mod/reports/<id>/draft, /api/mod/outside/<id>/draft   moderators only
//   GET/POST /api/votes, POST /api/proposals, POST /api/proposals/<id>/delete   monthly community vote (votes.js)

import { json, privateJson, NO_STORE, siteOrigin, isSameOrigin } from "./http.js";
import { login, callback, gitlabLogin, gitlabCallback, logout, me, getSession } from "./auth.js";
import { myIdentities, unlinkIdentity, saveProfile } from "./identities.js";
import { mergePreview, mergeAccounts } from "./merge.js";
import { issueCode } from "./forge.js";
import { listPosts, getPost, modPosts, savePost, postAction, pitch, pitchAction, draftFromReport } from "./posts.js";
import { repoAccessRoute } from "./github.js";
import { myRepos, listingInfo, createListing, editProject, adoptProject, licenseRecord, licenseText } from "./listings.js";
import { listComments, postComment, commentAction, postReport, modQueue, modResolve, modAppeal, myNotices, appealNotice, modRerate } from "./community.js";
import { addScreenshot, deleteScreenshot, setCover, serveScreenshot, serveHeldScreenshot, heldForProject, approveHeld, rejectHeld } from "./screenshots.js";
import { listVotes, castVote, propose, withdrawProposal } from "./votes.js";
import { reportForm, postOutsideReport, resolveOutside } from "./outside.js";
import { enterRelay, withdrawRelay, rankRelay } from "./relay.js";
import { awardBadge, userPage } from "./relay-badges.js";
import { relayState, addTask, taskAction, addContribution, contributionAction, resolveFlag } from "./relay-board.js";
import { startBuild, putBuildFile, activateBuild, rollbackBuild, removeBuild, buildInfo, playUrl } from "./builds.js";
import { sweepExpired } from "./signals.js";

const PROJECT_FIELDS =
  "p.id, p.title, p.kind, p.genre, p.status, p.base_game, p.tech, p.browser, p.license, p.note, p.tone, p.featured, p.repo_url, " +
  "p.handed_off_at, p.updated_at, p.created_at, p.intent, p.rating, p.content_notes, p.assets_license, p.name_rights, p.open_to_transfer, " +
  "u.handle AS owner, p.repo_host, (p.owner_id IS NOT NULL AND p.repo_id IS NOT NULL) AS owner_verified"
  + ", (SELECT s.id FROM screenshots s WHERE s.project_id = p.id AND s.held_at IS NULL ORDER BY s.is_cover DESC, s.id LIMIT 1) AS shot"
  + ", EXISTS (SELECT 1 FROM builds b WHERE b.project_id = p.id AND b.status = 'active') AS has_build";
// Projects removed by a moderator are hidden everywhere.
const PROJECT_FROM = "FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.hidden_at IS NULL";

function shape(row) {
  try { row.content_notes = JSON.parse(row.content_notes || "[]"); } catch { row.content_notes = []; }
  row.play_url = playUrl(row.id, !!row.has_build); // where the hosted build runs, if there is one
  delete row.has_build;
  return row;
}

// GET /api/projects/<id>/packet.md : the handoff packet as one Markdown file to download.
async function packetFile(env, id) {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) return notFound();
  const p = await env.DB.prepare(
    "SELECT p.id, p.title, p.kind, p.base_game, p.license, p.repo_url, p.rating, u.handle AS owner FROM projects p LEFT JOIN users u ON u.id = p.owner_id WHERE p.hidden_at IS NULL AND p.id = ?"
  ).bind(id).first();
  if (!p) return notFound();
  const k = await env.DB.prepare("SELECT works, broken, vision, agent_context, provenance, handoff_rules, updated_at FROM packets WHERE project_id = ?").bind(id).first();
  if (!k) return notFound();
  const one = (v) => String(v || "").replace(/\r\n?/g, "\n").trim();
  let prov = [];
  try { prov = JSON.parse(k.provenance || "[]"); } catch { prov = []; }
  const out = [
    "# " + one(p.title) + " · handoff packet", "",
    "From Brainchild: " + siteOrigin(env) + "/project.html?id=" + p.id,
    p.repo_url ? "Repository: " + one(p.repo_url) : null,
    "Maintainer: " + (p.owner ? "@" + p.owner : "unknown") + " · License: " + one(p.license) + (p.kind === "Mod" ? " · Mod for " + one(p.base_game) : ""),
    "Packet updated: " + k.updated_at, "",
    "## What works", "", one(k.works) || "(not filled in)", "",
    "## What's broken", "", one(k.broken) || "(not filled in)", "",
    "## What I was going for", "", one(k.vision) || "(not filled in)", "",
    "## Asset provenance", "",
    ...(Array.isArray(prov) && prov.length ? prov.map((x) => "- " + one(x && x.part) + ": " + one(x && x.how)) : ["(not filled in)"]), "",
    "## Agent context", "", "````", one(k.agent_context) || "(not filled in)", "````", "",
    k.handoff_rules ? one(k.handoff_rules) : null, ""
  ].filter((x) => x !== null).join("\n");
  return new Response(out, { headers: {
    "content-type": "text/markdown; charset=utf-8",
    "content-disposition": 'attachment; filename="' + p.id + '-handoff-packet.md"',
    "x-content-type-options": "nosniff",
    "cache-control": "public, max-age=0, s-maxage=60"
  } });
}

function notFound() {
  return json({ error: "not_found" }, 404, NO_STORE);
}

function methodNotAllowed(allow) {
  return json({ error: "method_not_allowed" }, 405, { allow, ...NO_STORE });
}

async function listProjects(env) {
  const { results } = await env.DB.prepare(
    `SELECT ${PROJECT_FIELDS} ${PROJECT_FROM} ORDER BY COALESCE(p.handed_off_at, p.updated_at) DESC, p.title`
  ).all();
  return json({ projects: results.map(shape) });
}

async function getProject(env, id) {
  if (!/^[a-z0-9-]{1,80}$/.test(id)) return notFound();
  const project = await env.DB.prepare(`SELECT ${PROJECT_FIELDS} ${PROJECT_FROM} AND p.id = ?`).bind(id).first();
  if (!project) return notFound();
  shape(project);
  const packet = await env.DB.prepare(
    "SELECT works, broken, vision, agent_context, provenance, handoff_rules, updated_at FROM packets WHERE project_id = ?"
  ).bind(id).first();
  const { results: lineage } = await env.DB.prepare(
    `SELECT u.handle, l.role, l.how, l.repo_full_name, l.repo_host, l.started_at, l.ended_at
       FROM lineage l JOIN users u ON u.id = l.user_id
      WHERE l.project_id = ? ORDER BY l.started_at, l.id`
  ).bind(id).all();
  const record = await env.DB.prepare(
    "SELECT version, spdx_id, commit_sha, recorded_at, detection, base_spdx, extra_text FROM license_records WHERE project_id = ? ORDER BY version DESC LIMIT 1"
  ).bind(id).first();
  project.license_record = record || null;
  // Held screenshots (waiting for a moderator) are left out; the maintainer sees them separately.
  const { results: shots } = await env.DB.prepare("SELECT id FROM screenshots WHERE project_id = ? AND held_at IS NULL ORDER BY is_cover DESC, id").bind(id).all();
  project.screenshots = shots.map((x) => x.id);
  project.build = project.play_url ? await buildInfo(env, id) : null; // version, upload date and commit of the hosted build
  // The public change log: which fields changed and when (never the old text).
  const { results: changes } = await env.DB.prepare(
    "SELECT changed_at, fields FROM project_changes WHERE project_id = ? ORDER BY id DESC LIMIT 15"
  ).bind(id).all();
  project.changes = changes.map((c) => { let fields = []; try { fields = JSON.parse(c.fields); } catch { fields = []; } return { at: c.changed_at, fields }; });
  if (packet && packet.provenance) {
    try { packet.provenance = JSON.parse(packet.provenance); } catch { packet.provenance = null; }
  }
  return json({ project, packet: packet || null, lineage });
}

// Routes that depend on who is asking. None of these are ever cached.
async function handlePrivate(request, env, ctx, url, path) {
  const method = request.method;
  if (path === "/api/auth/login") return method === "GET" ? login(request, env, url) : methodNotAllowed("GET");
  if (path === "/api/auth/callback") return method === "GET" ? callback(request, env, url) : methodNotAllowed("GET");
  if (path === "/api/auth/logout") return method === "POST" ? logout(request, env, ctx) : methodNotAllowed("POST");
  if (path === "/api/auth/gitlab/login") return method === "GET" ? gitlabLogin(request, env, url) : methodNotAllowed("GET");
  if (path === "/api/auth/gitlab/callback") return method === "GET" ? gitlabCallback(request, env, url) : methodNotAllowed("GET");
  if (path === "/api/me") {
    if (method !== "GET") return methodNotAllowed("GET");
    ctx.waitUntil(sweepExpired(env)); // expired network codes and sessions go, after the answer is sent
    return me(request, env, url);
  }
  if (path === "/api/my/repos") return method === "GET" ? myRepos(env, await getSession(request, env), url) : methodNotAllowed("GET");
  if (path === "/api/verify-code") return method === "POST" ? (isSameOrigin(request) ? issueCode(request, env, await getSession(request, env)) : json({ error: "forbidden" }, 403, NO_STORE)) : methodNotAllowed("POST");
  // The listing form's look at one repo, on either host: ?host=github|gitlab&repo=<owner/name, group/sub/name or GitLab id>
  if (path === "/api/listing-info") {
    if (method !== "GET") return methodNotAllowed("GET");
    return listingInfo(env, await getSession(request, env), ["gitlab", "selfhosted"].includes(url.searchParams.get("host")) ? url.searchParams.get("host") : "github", url.searchParams.get("repo") || "");
  }
  const repo = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/(access|listing-info)$/);
  if (repo) {
    if (method !== "GET") return methodNotAllowed("GET");
    let owner, name;
    try { owner = decodeURIComponent(repo[1]); name = decodeURIComponent(repo[2]); } catch { return notFound(); }
    const session = await getSession(request, env);
    return repo[3] === "access" ? repoAccessRoute(env, session, owner, name) : listingInfo(env, session, "github", owner + "/" + name);
  }
  if (path === "/api/projects") return createListing(request, env, ctx, await getSession(request, env)); // POST only (see handleApi)
  const edit = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/edit$/);
  if (edit) return method === "POST" ? editProject(request, env, ctx, await getSession(request, env), edit[1]) : methodNotAllowed("POST");
  const adopt = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/adopt$/);
  if (adopt) return method === "POST" ? adoptProject(request, env, ctx, await getSession(request, env), adopt[1]) : methodNotAllowed("POST");

  const session = await getSession(request, env);
  let m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/comments$/);
  if (m) return method === "GET" ? listComments(env, session, m[1]) : method === "POST" ? postComment(request, env, session, m[1]) : methodNotAllowed("GET, POST");
  m = path.match(/^\/api\/comments\/(\d{1,12})\/(like|pin|delete)$/);
  if (m) return method === "POST" ? commentAction(request, env, session, Number(m[1]), m[2]) : methodNotAllowed("POST");
  if (path === "/api/reports") return method === "POST" ? postReport(request, env, session) : methodNotAllowed("POST");
  if (path === "/api/relay") return method === "GET" ? relayState(env, session, url) : methodNotAllowed("GET");
  if (path === "/api/relay/tasks") return method === "POST" ? addTask(request, env, session) : methodNotAllowed("POST");
  m = path.match(/^\/api\/relay\/tasks\/(\d{1,12})\/(remove|claim|unclaim)$/);
  if (m) return method === "POST" ? taskAction(request, env, session, Number(m[1]), m[2]) : methodNotAllowed("POST");
  if (path === "/api/relay/badges") return method === "POST" ? awardBadge(request, env, session) : methodNotAllowed("POST");
  if (path === "/api/relay/contributions") return method === "POST" ? addContribution(request, env, session) : methodNotAllowed("POST");
  m = path.match(/^\/api\/relay\/contributions\/(\d{1,12})\/(withdraw|flag)$/);
  if (m) return method === "POST" ? contributionAction(request, env, session, Number(m[1]), m[2]) : methodNotAllowed("POST");
  m = path.match(/^\/api\/mod\/relay-flags\/(\d{1,12})\/resolve$/);
  if (m) return method === "POST" ? resolveFlag(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  if (path === "/api/relay/enter") return method === "POST" ? enterRelay(request, env, session) : methodNotAllowed("POST");
  if (path === "/api/relay/withdraw") return method === "POST" ? withdrawRelay(request, env, session) : methodNotAllowed("POST");
  if (path === "/api/relay/rank") return method === "POST" ? rankRelay(request, env, session) : methodNotAllowed("POST");
  if (path === "/api/report-form") return method === "GET" ? reportForm(env, url) : methodNotAllowed("GET");
  if (path === "/api/outside-reports") return method === "POST" ? postOutsideReport(request, env, url) : methodNotAllowed("POST");
  m = path.match(/^\/api\/mod\/outside\/(\d{1,12})\/resolve$/);
  if (m) return method === "POST" ? resolveOutside(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  if (path === "/api/mod/reports") return method === "GET" ? modQueue(request, env, session, url) : methodNotAllowed("GET");
  if (path === "/api/pitches") return method === "POST" ? pitch(request, env, session) : methodNotAllowed("POST");
  m = path.match(/^\/api\/mod\/projects\/([a-z0-9-]{1,80})\/rating$/);
  if (m) return method === "POST" ? modRerate(request, env, session, m[1]) : methodNotAllowed("POST");
  if (path === "/api/mod/posts") return method === "GET" ? modPosts(request, env, session) : method === "POST" ? savePost(request, env, session) : methodNotAllowed("GET, POST");
  m = path.match(/^\/api\/mod\/posts\/(\d{1,12})\/(publish|unpublish|delete)$/);
  if (m) return method === "POST" ? postAction(request, env, session, Number(m[1]), m[2]) : methodNotAllowed("POST");
  m = path.match(/^\/api\/mod\/pitches\/(\d{1,12})\/(draft|decline)$/);
  if (m) return method === "POST" ? pitchAction(request, env, session, Number(m[1]), m[2]) : methodNotAllowed("POST");
  m = path.match(/^\/api\/mod\/(reports|outside)\/(\d{1,12})\/draft$/);
  if (m) return method === "POST" ? draftFromReport(request, env, session, Number(m[2]), m[1] === "outside") : methodNotAllowed("POST");
  if (path === "/api/mod/merge") return method === "GET" ? mergePreview(request, env, session, url) : method === "POST" ? mergeAccounts(request, env, session) : methodNotAllowed("GET, POST");
  m = path.match(/^\/api\/mod\/reports\/(\d{1,12})\/resolve$/);
  if (m) return method === "POST" ? modResolve(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  m = path.match(/^\/api\/mod\/actions\/(\d{1,12})\/appeal$/);
  if (m) return method === "POST" ? modAppeal(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  if (path === "/api/my/notices") return method === "GET" ? myNotices(env, session) : methodNotAllowed("GET");
  if (path === "/api/my/identities") return method === "GET" ? myIdentities(env, session) : methodNotAllowed("GET");
  m = path.match(/^\/api\/my\/identities\/(github|gitlab)\/unlink$/);
  if (m) return method === "POST" ? unlinkIdentity(request, env, session, m[1]) : methodNotAllowed("POST");
  if (path === "/api/my/profile") return method === "POST" ? saveProfile(request, env, session) : methodNotAllowed("POST");
  m = path.match(/^\/api\/my\/notices\/(\d{1,12})\/appeal$/);
  if (m) return method === "POST" ? appealNotice(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/builds$/);
  if (m) return method === "POST" ? startBuild(request, env, ctx, session, m[1]) : methodNotAllowed("POST");
  m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/builds\/rollback$/);
  if (m) return method === "POST" ? rollbackBuild(request, env, ctx, session, m[1]) : methodNotAllowed("POST");
  m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/builds\/remove$/);
  if (m) return method === "POST" ? removeBuild(request, env, ctx, session, m[1]) : methodNotAllowed("POST");
  m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/builds\/([a-f0-9]{20})\/files$/);
  if (m) return method === "PUT" ? putBuildFile(request, env, session, m[1], m[2], url) : methodNotAllowed("PUT");
  m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/builds\/([a-f0-9]{20})\/activate$/);
  if (m) return method === "POST" ? activateBuild(request, env, ctx, session, m[1], m[2]) : methodNotAllowed("POST");
  if (path === "/api/votes") return method === "GET" ? listVotes(env, session) : method === "POST" ? castVote(request, env, session) : methodNotAllowed("GET, POST");
  if (path === "/api/proposals") return method === "POST" ? propose(request, env, session) : methodNotAllowed("POST");
  m = path.match(/^\/api\/proposals\/(\d{1,12})\/delete$/);
  if (m) return method === "POST" ? withdrawProposal(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  m = path.match(/^\/api\/projects\/([a-z0-9-]{1,80})\/screenshots$/);
  if (m) return method === "POST" ? addScreenshot(request, env, session, m[1]) : method === "GET" ? heldForProject(env, session, m[1]) : methodNotAllowed("GET, POST");
  m = path.match(/^\/api\/screenshots\/(\d{1,12})\/cover$/);
  if (m) return method === "POST" ? setCover(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  m = path.match(/^\/api\/screenshots\/(\d{1,12})\/delete$/);
  if (m) return method === "POST" ? deleteScreenshot(request, env, session, Number(m[1])) : methodNotAllowed("POST");
  m = path.match(/^\/api\/screenshots\/(\d{1,12})\/held$/);
  if (m) return method === "GET" ? serveHeldScreenshot(env, session, Number(m[1])) : methodNotAllowed("GET");
  m = path.match(/^\/api\/mod\/screenshots\/(\d{1,12})\/(approve|reject)$/);
  if (m) return method === "POST" ? (m[2] === "approve" ? approveHeld(request, env, session, Number(m[1])) : rejectHeld(request, env, session, Number(m[1]))) : methodNotAllowed("POST");
  return null;
}

async function handleApi(request, env, ctx, url) {
  const path = url.pathname.replace(/\/+$/, "");

  if (path.startsWith("/api/auth/") || path === "/api/me" || path.startsWith("/api/repos/") || path.startsWith("/api/my/") || path === "/api/listing-info" || path === "/api/verify-code" ||
      (path === "/api/projects" && request.method === "POST") || /^\/api\/projects\/[^/]+\/(adopt|edit|comments|screenshots|builds)(\/.*)?$/.test(path) ||
      path.startsWith("/api/comments/") || path === "/api/reports" || path === "/api/relay" || path.startsWith("/api/relay/") || path === "/api/report-form" || path === "/api/outside-reports" || path === "/api/votes" || path.startsWith("/api/proposals") || path.startsWith("/api/mod/") || path === "/api/pitches" || /^\/api\/screenshots\/\d+\/(delete|held|cover)$/.test(path)) {
    try {
      return (await handlePrivate(request, env, ctx, url, path)) || notFound();
    } catch (err) {
      console.error("api error", err && err.message);
      return privateJson({ error: "server_error" }, 500);
    }
  }

  // Public, read-only listings.
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");

  // Serve from Cloudflare's edge cache when we can, to save database reads.
  // A fault in the cache must never take the API down, so it is treated as a miss.
  const cache = caches.default;
  let cached = null;
  try { cached = await cache.match(request); } catch { cached = null; }
  if (cached) return cached;

  let response;
  try {
    if (path === "/api/health") {
      response = json({ ok: true }, 200, NO_STORE);
    } else if (path === "/api/projects") {
      response = await listProjects(env);
    } else if (/^\/api\/projects\/[a-z0-9-]{1,80}\/packet\.md$/.test(path)) {
      response = await packetFile(env, path.split("/")[3]);
    } else if (/^\/api\/projects\/[^/]+\/license$/.test(path)) {
      response = await licenseRecord(env, ctx, path.split("/")[3]);
    } else if (/^\/api\/screenshots\/\d{1,12}$/.test(path)) {
      response = await serveScreenshot(env, Number(path.split("/")[3]));
    } else if (path === "/api/posts") {
      response = await listPosts(env);
    } else if (/^\/api\/posts\/[a-z0-9-]{1,80}$/.test(path)) {
      response = await getPost(env, path.split("/")[3]);
    } else if (/^\/api\/users\/[^/]+$/.test(path)) {
      let handle;
      try { handle = decodeURIComponent(path.slice("/api/users/".length)); } catch { handle = ""; }
      response = await userPage(env, handle);
    } else if (path.startsWith("/api/license-text/")) {
      response = await licenseText(env, url, path.slice("/api/license-text/".length));
    } else if (path.startsWith("/api/projects/")) {
      let id;
      try { id = decodeURIComponent(path.slice("/api/projects/".length)); } catch { id = ""; }
      response = await getProject(env, id);
    } else {
      response = notFound();
    }
  } catch (err) {
    console.error("api error", err && err.message);
    return json({ error: "server_error" }, 500, NO_STORE);
  }

  if (response.status === 200 && response.headers.get("cache-control") !== "no-store") {
    ctx.waitUntil(cache.put(request, response.clone()).catch(() => {}));
  }
  return response;
}

// The project page is one static file for every project, and youth-protection software reads the raw
// HTML. So for a Mature listing the Worker rewrites the page's age label from 0 to 18 here, never in the
// browser (owner's decision, 15 Nov: /age-de.xml defaults to 18; every page says 0 except Mature ones).
const AGE_META = (age) => "age=" + age + " info=https://brainchild.nexus/age-de.xml v=1.0 area=brainchild.nexus protocol=all";
async function projectPage(request, env, url) {
  const res = await env.ASSETS.fetch(request);
  const id = url.searchParams.get("id") || "";
  if (res.status !== 200 || !/^[a-z0-9-]{1,80}$/.test(id) || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  let mature = false;
  try {
    const p = await env.DB.prepare("SELECT rating FROM projects WHERE id = ? AND hidden_at IS NULL").bind(id).first();
    mature = !!p && p.rating === "mature";
  } catch { mature = true; } // if the rating can't be read, err on the side of 18
  if (!mature) return res;
  const out = new HTMLRewriter().on('meta[name="age-de-meta-label"]', { element(el) { el.setAttribute("content", AGE_META(18)); } }).transform(res);
  const headers = new Headers(out.headers);
  headers.set("cache-control", "no-cache"); // the label follows the rating, which a moderator can change
  return new Response(out.body, { status: out.status, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return handleApi(request, env, ctx, url);
    }
    if (url.pathname === "/project" || url.pathname === "/project.html") return projectPage(request, env, url);
    // Anything else is a static file (or the 404 page) from site/.
    return env.ASSETS.fetch(request);
  }
};
