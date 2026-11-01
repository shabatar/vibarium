// The queue of apps waiting for the AI. One at a time, since each review loads a model.
import path from 'node:path';
import { scout } from './agent.js';
import { annotate, setupLooksDone } from './plan.js';
import { stackOf } from './scanner.js';

const REVIEW_TIMEOUT_MS = 5 * 60 * 1000;

export class ReviewQueue {
  constructor({ store, ollama, supervisor, onChange, turnMs }) {
    this.store = store;
    this.ollama = ollama;
    this.supervisor = supervisor;
    this.onChange = onChange;
    this.turnMs = turnMs;
    this.waiting = [];
    this.active = null;
  }

  // A review interrupted by a restart would otherwise look busy forever.
  recoverInterrupted() {
    for (const app of this.store.apps) {
      if (['running', 'queued'].includes(app.review?.state)) app.review.state = 'interrupted';
    }
  }

  isBusy(app) {
    return ['running', 'queued'].includes(app.review?.state);
  }

  enqueue(app, hint) {
    app.review = { state: 'queued', steps: [], hint: hint || null, startedAt: Date.now() };
    this.store.save();
    this.waiting.push(app.id);
    this.onChange();
    this.next();
  }

  cancel(app) {
    if (this.active?.id === app.id) {
      this.active.controller.abort();
    } else if (this.waiting.includes(app.id)) {
      this.waiting.splice(this.waiting.indexOf(app.id), 1);
      app.review.state = 'cancelled';
      this.store.save();
      this.onChange();
    }
  }

  next() {
    if (this.active) return;
    const id = this.waiting.shift();
    if (!id) return;
    const app = this.store.app(id);
    if (!app) { this.next(); return; }
    this.run(app);
  }

  async run(app) {
    const controller = new AbortController();
    this.active = { id: app.id, controller };
    app.review.state = 'running';
    app.review.startedAt = Date.now();
    this.onChange();
    try {
      const result = await scout({
        ollama: this.ollama,
        appDir: app.path,
        model: this.store.settings.scoutModel,
        hint: app.review.hint,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REVIEW_TIMEOUT_MS)]),
        turnMs: this.turnMs,
        onStep: (step) => { app.review.steps.push(step); this.onChange(); },
      });
      if (controller.signal.aborted) {
        app.review.state = 'cancelled';
      } else {
        this.applyResult(app, result);
      }
    } catch (err) {
      console.error(`Review of ${app.name} failed:`, err.message);
      app.review.state = 'failed';
      app.review.note = err.message;
    } finally {
      this.active = null;
      // The app may have been removed while the model was thinking.
      if (this.store.app(app.id)) this.store.save();
      this.onChange();
      this.next();
    }
  }

  applyResult(app, result) {
    // A best guess is better than nothing, but not better than a plan you already had.
    if (result.source === 'heuristic' && app.plan) {
      app.review.state = 'failed';
      app.review.note = `${result.note || 'The AI could not finish.'} Your plan was left as it was.`;
      return;
    }
    if (result.plan) {
      result.plan.services = result.plan.services.map((svc) => annotate(app.path, {
        ...svc, setupDone: setupLooksDone(path.join(app.path, svc.cwd), svc.setup),
      }));
      this.supervisor.forget(app.id);
      app.plan = result.plan;
      app.stack = stackOf(app.path);
      app.approved = false;
      app.planSource = result.source;
      app.planModel = result.model || null;
    }
    app.review.state = result.plan ? 'done' : 'failed';
    app.review.note = result.note || null;
  }
}
