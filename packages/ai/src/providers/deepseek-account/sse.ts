/** Minimal incremental Server-Sent Events parser (spec-compatible enough for DeepSeek streams). */

export interface SseMessage {
  /** Event name, or null for an unnamed (default "message") event. */
  event: string | null;
  data: string;
  id?: string;
}

export class SseParser {
  private buffer = '';
  private eventName: string | null = null;
  private dataLines: string[] = [];
  private lastId: string | undefined;

  /** Feed a chunk of text; returns every complete SSE message found. */
  feed(chunk: string): SseMessage[] {
    const messages: SseMessage[] = [];
    let text = this.buffer + chunk;

    // Keep a trailing CR pending, because the following chunk might start with LF.
    let pendingCr = '';
    if (text.endsWith('\r')) {
      pendingCr = '\r';
      text = text.slice(0, -1);
    }
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    const lines = text.split('\n');
    const remainder = lines.pop() ?? '';
    this.buffer = remainder + pendingCr;

    for (const line of lines) {
      const message = this.processLine(line);
      if (message) messages.push(message);
    }
    return messages;
  }

  /** Flush any buffered final event at end-of-stream. */
  end(): SseMessage[] {
    const messages: SseMessage[] = [];
    let rest = this.buffer;
    this.buffer = '';
    if (rest.endsWith('\r')) rest = rest.slice(0, -1);
    if (rest.length > 0) {
      for (const line of rest.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')) {
        const message = this.processLine(line);
        if (message) messages.push(message);
      }
    }
    const final = this.dispatch();
    if (final) messages.push(final);
    return messages;
  }

  private processLine(line: string): SseMessage | null {
    if (line === '') return this.dispatch();
    if (line.startsWith(':')) return null; // comment / heartbeat

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'event':
        this.eventName = value;
        break;
      case 'data':
        this.dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\u0000')) this.lastId = value;
        break;
      case 'retry':
        // Reconnection interval is not used by this client.
        break;
      default:
        break;
    }
    return null;
  }

  private dispatch(): SseMessage | null {
    if (this.dataLines.length === 0) {
      this.eventName = null;
      return null;
    }
    const message: SseMessage = {
      event: this.eventName,
      data: this.dataLines.join('\n'),
      id: this.lastId,
    };
    this.eventName = null;
    this.dataLines = [];
    return message;
  }
}
