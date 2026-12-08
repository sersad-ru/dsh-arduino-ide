/**
 * Minimal Chrome DevTools Protocol client for a running Arduino IDE 2.x window.
 *
 * The IDE is an Electron/Theia application. Started with
 * `--remote-debugging-port=9222` it exposes its renderer (the Theia frontend,
 * which hosts Monaco) on that port, so every editor action can be driven from
 * here exactly as a user would drive it.
 *
 * The server never writes project files itself: all mutations go through the
 * IDE's own editor buffers and its own `core.save` command, so the IDE stays
 * the single owner of the project.
 */

import WebSocket from 'ws';

const DEFAULT_PORT = 9222;

/** Thrown when the IDE window cannot be reached or is not ready. */
export class IdeNotReachableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IdeNotReachableError';
  }
}

/** Returned to the model as a plain tool error, not a crash. */
export class IdeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IdeError';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A connection to the Arduino IDE frontend.
 *
 * One instance is reused for the lifetime of the MCP server. Connections are
 * opened lazily and reopened automatically when the IDE is restarted or its
 * debugging port changes.
 */
export class IdeConnection {
  constructor({ port = DEFAULT_PORT, host = '127.0.0.1' } = {}) {
    this.port = port;
    this.host = host;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.target = null;
  }

  get baseUrl() {
    return `http://${this.host}:${this.port}`;
  }

  /** List renderer targets exposed by the IDE. */
  async listTargets() {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/json/list`, {
        signal: AbortSignal.timeout(4000),
      });
    } catch (error) {
      throw new IdeNotReachableError(
        `Cannot reach Arduino IDE at ${this.baseUrl} (${error.message}). ` +
          'Start the IDE with --remote-debugging-port=' +
          this.port +
          ' and keep its window open.'
      );
    }
    if (!response.ok) {
      throw new IdeNotReachableError(
        `Arduino IDE debugging endpoint answered HTTP ${response.status}.`
      );
    }
    const targets = await response.json();
    return targets.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  }

  /** Connect to the main IDE window, if not already connected. */
  async connect() {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return this;
    }
    await this.disconnect();

    const targets = await this.listTargets();
    if (targets.length === 0) {
      throw new IdeNotReachableError(
        'Arduino IDE is running but exposes no debuggable window yet. ' +
          'Wait until the IDE window has finished loading.'
      );
    }
    // The real workbench is the window whose title ends with the IDE version
    // and which loads the frontend bundle; pick the largest/primary one.
    const target =
      targets.find((item) => /Arduino IDE/i.test(item.title || '')) ?? targets[0];
    this.target = target;

    await new Promise((resolve, reject) => {
      const socket = new WebSocket(target.webSocketDebuggerUrl, {
        maxPayload: 64 * 1024 * 1024,
      });
      const onError = (error) => {
        socket.off('open', onOpen);
        reject(
          new IdeNotReachableError(
            `Cannot open a debugging session with the Arduino IDE window: ${error.message}`
          )
        );
      };
      const onOpen = () => {
        socket.off('error', onError);
        socket.on('error', () => {
          /* handled by close */
        });
        resolve();
      };
      socket.once('error', onError);
      socket.once('open', onOpen);
      socket.on('message', (raw) => this.onMessage(raw));
      socket.on('close', () => this.onClose());
      this.socket = socket;
    });

    await this.send('Runtime.enable', {});
    return this;
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        reject(new IdeError(message.error.message || JSON.stringify(message.error)));
      } else {
        resolve(message.result);
      }
    }
  }

  onClose() {
    for (const { reject } of this.pending.values()) {
      reject(new IdeError('The Arduino IDE window closed the debugging session.'));
    }
    this.pending.clear();
    this.socket = null;
  }

  async disconnect() {
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        /* ignore */
      }
      this.socket = null;
    }
  }

  send(method, params = {}) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new IdeError('Not connected to the Arduino IDE window.');
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(payload, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(new IdeError(`Failed to talk to the IDE: ${error.message}`));
        }
      });
    });
  }

  /**
   * Send a CDP command without waiting for its result.
   *
   * Needed for IDE commands that stay pending until a dialog closes: the
   * command must start, but it must not hold up the call that fills the dialog.
   */
  async fire(method, params = {}) {
    await this.connect();
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }), () => {
      /* the reply is ignored */
    });
  }

  /**
   * Evaluate an expression without awaiting its promise result.
   *
   * `Runtime.evaluate` with `awaitPromise: false` returns as soon as the
   * expression yields, so a call that opens a modal dialog can start and the
   * dialog can then be filled in by a second call.
   */
  async evaluateNoWait(expression) {
    await this.connect();
    await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: false,
      returnByValue: true,
    });
  }

  /**
   * Evaluate an expression string inside the IDE frontend and return its
   * JSON value. Exceptions inside the page are surfaced as IdeError with the
   * original message.
   */
  async evaluate(expression, { timeoutMs = 30000 } = {}) {
    await this.connect();
    const result = await Promise.race([
      this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        includeCommandLineAPI: false,
        timeout: timeoutMs,
      }),
      sleep(timeoutMs + 1000).then(() => {
        throw new IdeError(
          `The IDE did not answer within ${timeoutMs} ms. A modal dialog may be open in the IDE.`
        );
      }),
    ]);

    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      const text =
        details.exception?.description ||
        details.exception?.value ||
        details.text ||
        'Unknown error inside the IDE';
      throw new IdeError(String(text).split('\n')[0]);
    }
    return result.result?.value;
  }
}
