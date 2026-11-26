export class SseConnection {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.es = null;
    this.projectId = null;
    this.reconnectTimer = null;
    this.closed = false;
  }

  connect(projectId) {
    this.close();
    this.closed = false;
    this.projectId = projectId;

    const qs = projectId ? `?project=${encodeURIComponent(projectId)}` : "";
    const es = new EventSource(`/api/events${qs}`);
    this.es = es;

    const bind = (evtName) => {
      es.addEventListener(evtName, (evt) => {
        let data = null;
        try {
          data = evt.data ? JSON.parse(evt.data) : null;
        } catch {
          data = evt.data;
        }
        const cb = this.handlers[evtName];
        if (typeof cb === "function") cb(data);
      });
    };

    for (const evtName of [
      "state_init",
      "blender_status",
      "job_started",
      "job_progress",
      "job_log",
      "job_skipped",
      "job_finished",
      "modules_updated",
      "sequence_updated",
      "assets_updated",
      "error",
    ]) {
      bind(evtName);
    }

    es.onerror = () => {
      // EventSource handles native retry; only log silently via handler if provided
      if (typeof this.handlers.connection_error === "function") {
        this.handlers.connection_error();
      }
    };
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.es) {
      this.es.close();
      this.es = null;
    }
  }
}
