export class ApiError extends Error {
  constructor(message, { status = 500, code = "API_ERROR", details = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function requestJson(url, options = {}) {
  const { method = "GET", body = undefined, headers = {} } = options;
  const init = {
    method,
    headers: {
      Accept: "application/json",
      ...headers,
    },
    cache: "no-store",
  };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new ApiError(err?.message || "Network request failed", {
      status: 0,
      code: "NETWORK_ERROR",
    });
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { ok: false, error: text };
    }
  }

  if (!res.ok || data?.ok === false) {
    const detailMsg = Array.isArray(data?.details) && data.details.length > 0
      ? ` — ${data.details.map((d) => `${d.path || ""} ${d.message || ""}`.trim()).join("; ")}`
      : "";
    throw new ApiError(`${data?.error || `HTTP ${res.status}`}${detailMsg}`, {
      status: res.status,
      code: data?.code || `HTTP_${res.status}`,
      details: data?.details || null,
    });
  }

  return data;
}

const qProj = (projectId) => (projectId ? `project=${encodeURIComponent(projectId)}` : "");

export const api = {
  getState(projectId, { includeScene = false } = {}) {
    const params = [];
    if (projectId) params.push(qProj(projectId));
    if (includeScene) params.push("include_scene=1");
    const qs = params.length ? `?${params.join("&")}` : "";
    return requestJson(`/api/state${qs}`);
  },

  getProjects() {
    return requestJson("/api/projects");
  },

  discoverProjects() {
    return requestJson("/api/projects/discover", { method: "POST", body: {} });
  },

  getJobs() {
    return requestJson("/api/jobs");
  },

  cancelJob(jobId) {
    return requestJson(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: {},
    });
  },

  inspectScene(projectId, { source = null } = {}) {
    const params = [];
    if (projectId) params.push(qProj(projectId));
    if (source) params.push(`source=${encodeURIComponent(source)}`);
    const qs = params.length ? `?${params.join("&")}` : "";
    return requestJson(`/api/blender/scene${qs}`);
  },

  jumpBlender({ project, frame, camera = null, beat_id = null }) {
    return requestJson("/api/blender/jump", {
      method: "POST",
      body: { project, frame, camera, beat_id },
    });
  },

  pullCamera({ project, camera = null }) {
    return requestJson("/api/blender/pull-camera", {
      method: "POST",
      body: { project, camera },
    });
  },

  pushCamera(payload) {
    return requestJson("/api/blender/push-camera", {
      method: "POST",
      body: payload,
    });
  },

  viewportPreview({ project, beat_id = null, frame = null, camera = null }) {
    return requestJson("/api/blender/viewport-preview", {
      method: "POST",
      body: { project, beat_id, frame, camera },
    });
  },

  getModuleCatalog() {
    return requestJson("/api/modules/catalog");
  },

  getModules(projectId) {
    return requestJson(`/api/modules?${qProj(projectId)}`);
  },

  putModules(projectId, modules) {
    return requestJson(`/api/modules?${qProj(projectId)}`, {
      method: "PUT",
      body: { project: projectId, modules },
    });
  },

  applyModules({ project, module_ids = undefined }) {
    const body = { project };
    if (Array.isArray(module_ids)) body.module_ids = module_ids;
    return requestJson("/api/modules/apply", { method: "POST", body });
  },

  bakeModules({ project, module_ids = undefined }) {
    const body = { project };
    if (Array.isArray(module_ids)) body.module_ids = module_ids;
    return requestJson("/api/modules/bake", { method: "POST", body });
  },

  getBeats(projectId) {
    return requestJson(`/api/beats?${qProj(projectId)}`);
  },

  putBeats(projectId, beatsDoc) {
    return requestJson(`/api/beats?${qProj(projectId)}`, {
      method: "PUT",
      body: { ...beatsDoc, project: projectId },
    });
  },

  syncBeats(projectId) {
    return requestJson("/api/beats/sync", {
      method: "POST",
      body: { project: projectId },
    });
  },

  renderPreview(payload) {
    return requestJson("/api/render/preview", {
      method: "POST",
      body: payload,
    });
  },

  renderQuick(payload) {
    return requestJson("/api/render/quick", {
      method: "POST",
      body: payload,
    });
  },

  renderStills(payload) {
    return requestJson("/api/render/stills", {
      method: "POST",
      body: payload,
    });
  },

  renderEevee(payload) {
    return requestJson("/api/render/eevee", {
      method: "POST",
      body: payload,
    });
  },

  renderFinal(payload) {
    return requestJson("/api/render/final", {
      method: "POST",
      body: payload,
    });
  },
};
