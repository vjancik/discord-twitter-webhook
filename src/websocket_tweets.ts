import WebSocket, { type RawData } from "ws";
import { mkdir, writeFile } from "node:fs/promises";
import { type ClientRequest, type IncomingMessage } from "node:http";
import * as path from "node:path";

import { type TwitterApiEvent, type TwitterTweetEvent } from "./twitter_types.js";

export type TwitterApiClientOptions = {
  apiKey: string;
  websocketUrl?: string;
};

type TweetSubscriber = (event: TwitterTweetEvent) => void;

const defaultWebsocketUrl = "wss://ws.twitterapi.io/twitter/tweet/websocket";
const twitterApiMessageDirectory = path.resolve(process.cwd(), "twitterApiMessages");

const getBinarySize = (rawData: RawData): number => {
  if (typeof rawData === "string") {
    return Buffer.byteLength(rawData);
  }

  if (Array.isArray(rawData)) {
    return rawData.reduce((total, chunk) => total + chunk.length, 0);
  }

  if (rawData instanceof ArrayBuffer) {
    return rawData.byteLength;
  }

  return rawData.byteLength;
};

const toUtf8String = (rawData: RawData): string => {
  if (typeof rawData === "string") {
    return rawData;
  }

  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString("utf8");
  }

  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString("utf8");
  }

  return rawData.toString("utf8");
};

export class TwitterApiClient {
  private websocket: WebSocket | undefined = undefined;
  private readonly subscribers = new Set<TweetSubscriber>();
  private readonly websocketUrl: string;
  private readonly apiKey: string;
  private retryAttempts = 0;
  private retryTimeout: ReturnType<typeof setTimeout> | undefined = undefined;
  private isDisconnecting = false;
  private readonly maxRetries = 8;
  private readonly baseRetryDelayMs = 2000;
  private readonly maxRetryDelayMs = 10000;

  constructor(options: TwitterApiClientOptions) {
    this.websocketUrl = options.websocketUrl ?? defaultWebsocketUrl;
    this.apiKey = options.apiKey;

    this.ensureMessageDirectory();
    this.connectWebSocket();
  }

  subscribeTweets(handler: TweetSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }

  disconnect(code?: number) {
    this.isDisconnecting = true;
    this.clearRetryTimeout();

    const websocket = this.websocket;
    if (!websocket) {
      return;
    }

    if (
      websocket.readyState === WebSocket.OPEN ||
      websocket.readyState === WebSocket.CONNECTING
    ) {
      websocket.close(code);
    }
  }

  private connectWebSocket() {
    if (this.isDisconnecting) {
      return;
    }

    this.clearRetryTimeout();

    const websocket = new WebSocket(this.websocketUrl, {
      headers: {
        "x-api-key": this.apiKey,
      },
    });

    this.websocket = websocket;

    websocket.on("open", () => {
      this.retryAttempts = 0;
      console.log("Connected to " + this.websocketUrl + ".");
    });

    websocket.on("message", (rawData: RawData, isBinary: boolean) => {
      this.handleMessage(rawData, isBinary);
    });

    websocket.on("close", (code: number, reason: Buffer) => {
      if (this.websocket === websocket) {
        this.websocket = undefined;
      }

      const description = reason.toString() || "no reason provided";
      console.log("WebSocket closed with code " + code + " (" + description + ").");
    });

    websocket.on("error", (error: Error) => {
      console.error("WebSocket error:", error);
    });

    websocket.on(
      "unexpected-response",
      (request: ClientRequest, response: IncomingMessage) => {
        this.handleUnexpectedResponse(websocket, request, response).catch(
          (error: unknown) => {
            console.error("Failed to process unexpected WebSocket response.", error);
          },
        );
      },
    );
  }

  private async handleUnexpectedResponse(
    websocket: WebSocket,
    request: ClientRequest,
    response: IncomingMessage,
  ): Promise<void> {
    if (response.statusCode !== 403) {
      return;
    }

    const statusMessage = response.statusMessage ?? "Forbidden";
    console.warn(
      "WebSocket handshake responded with HTTP " +
        response.statusCode +
        " (" +
        statusMessage +
        ").",
    );
    console.warn("HTTP 403 response headers:", response.headers);

    let responseBody: string | undefined;
    try {
      responseBody = await this.readResponseBody(response);
    } catch (error) {
      console.warn("Failed to read HTTP 403 response body.", error);
    } finally {
      request.destroy();

      if (!response.readableEnded) {
        response.resume();
      }
    }

    if (responseBody && responseBody.trim().length > 0) {
      const trimmedBody = responseBody.trim();
      try {
        const parsedBody = JSON.parse(trimmedBody);
        console.warn("HTTP 403 response body (JSON):", parsedBody);
      } catch {
        console.warn("HTTP 403 response body (text):", trimmedBody);
      }
    } else {
      console.warn("HTTP 403 response body: <empty>");
    }

    if (this.websocket === websocket) {
      this.websocket = undefined;
    }

    websocket.removeAllListeners();
    if (websocket.readyState !== WebSocket.CONNECTING) {
      websocket.terminate();
    }

    if (this.isDisconnecting) {
      return;
    }

    this.scheduleForbiddenRetry();
  }

  private scheduleForbiddenRetry(): void {
    if (this.retryAttempts >= this.maxRetries) {
      console.error(
        "WebSocket handshake returned HTTP 403 and exceeded retry limit (" +
          this.maxRetries +
          ").",
      );
      return;
    }

    const delay = Math.min(
      this.baseRetryDelayMs * 2 ** this.retryAttempts,
      this.maxRetryDelayMs,
    );
    const attemptNumber = this.retryAttempts + 1;

    console.warn(
      "Retrying WebSocket connection in " +
        delay +
        "ms after HTTP 403 (attempt " +
        attemptNumber +
        " of " +
        this.maxRetries +
        ").",
    );

    this.retryAttempts += 1;

    this.clearRetryTimeout();
    this.retryTimeout = setTimeout(() => {
      this.retryTimeout = undefined;
      this.connectWebSocket();
    }, delay);
  }

  private async readResponseBody(
    response: IncomingMessage,
  ): Promise<string | undefined> {
    const chunks: Buffer[] = [];

    for await (const chunk of response) {
      const bufferChunk = typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk);

      chunks.push(bufferChunk);
    }

    if (chunks.length === 0) {
      return undefined;
    }

    return Buffer.concat(chunks).toString("utf8");
  }

  private clearRetryTimeout() {
    if (!this.retryTimeout) {
      return;
    }

    clearTimeout(this.retryTimeout);
    this.retryTimeout = undefined;
  }

  private handleMessage(rawData: RawData, isBinary: boolean) {
    if (isBinary) {
      const binarySize = getBinarySize(rawData);
      console.log("Received binary message (" + binarySize + " bytes).");
      return;
    }

    const messageText = toUtf8String(rawData);
    const event = this.parseJsonMessage(messageText);

    if (!event) {
      return;
    }

    this.logEvent(event);

    if (this.isTweetEvent(event)) {
      this.archiveMessage(JSON.stringify(event, null, 2));
      this.notifyTweetSubscribers(event);
      return;
    }

    if (this.isPingEvent(event)) {
      return;
    }

    this.archiveMessage(JSON.stringify(event, null, 2));
  }

  private parseJsonMessage(messageText: string): TwitterApiEvent | undefined {
    try {
      const parsed = JSON.parse(messageText);

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        console.warn("Ignoring non-object JSON message from Twitter API.");
        return undefined;
      }

      return parsed as TwitterApiEvent;
    } catch (error) {
      console.warn("Failed to parse Twitter API message as JSON.", error);
      return undefined;
    }
  }

  private isPingEvent(event: TwitterApiEvent): boolean {
    return event.event_type === "ping";
  }

  private isTweetEvent(event: TwitterApiEvent): event is TwitterTweetEvent {
    return event.event_type === "tweet" && Array.isArray(event.tweets);
  }

  private logEvent(event: TwitterApiEvent) {
    const isoTimestamp = this.toIsoTimestamp(event.timestamp);
    const eventType = event.event_type ?? "unknown";
    console.log(isoTimestamp + ": websocket message - Type: " + eventType);
  }

  private toIsoTimestamp(timestamp: unknown): string {
    const convert = (value: number): string => {
      if (!Number.isFinite(value)) {
        return new Date().toISOString();
      }

      const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
      return new Date(milliseconds).toISOString();
    };

    if (typeof timestamp === "number") {
      return convert(timestamp);
    }

    if (typeof timestamp === "string") {
      const numericValue = Number.parseFloat(timestamp);
      if (!Number.isNaN(numericValue)) {
        return convert(numericValue);
      }
    }

    return new Date().toISOString();
  }

  private async ensureMessageDirectory(): Promise<void> {
    try {
      await mkdir(twitterApiMessageDirectory, { recursive: true });
    } catch (error) {
      console.error("Failed to ensure twitterApiMessages directory exists.", error);
    }
  }

  private async archiveMessage(messageText: string): Promise<void> {
    try {
      const fileName = Date.now().toString() + ".json";
      const filePath = path.join(twitterApiMessageDirectory, fileName);
      await writeFile(filePath, messageText);
    } catch (error) {
      console.error("Failed to persist Twitter API message.", error);
    }
  }

  private notifyTweetSubscribers(event: TwitterTweetEvent): void {
    for (const handler of this.subscribers) {
      try {
        handler(event);
      } catch (error) {
        console.error("Message subscriber threw an error.", error);
      }
    }
  }
}

