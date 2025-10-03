import WebSocket, { type RawData } from "ws";
import { mkdir, writeFile } from "node:fs/promises";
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
  private readonly websocket: WebSocket;
  private readonly subscribers = new Set<TweetSubscriber>();

  constructor(options: TwitterApiClientOptions) {
    const websocketUrl = options.websocketUrl ?? defaultWebsocketUrl;

    void this.ensureMessageDirectory();

    this.websocket = new WebSocket(websocketUrl, {
      headers: {
        "x-api-key": options.apiKey,
      },
    });

    this.websocket.on("open", () => {
      console.log("Connected to " + websocketUrl + ".");
    });

    this.websocket.on("message", (rawData: RawData, isBinary: boolean) => {
      this.handleMessage(rawData, isBinary);
    });

    this.websocket.on("close", (code: number, reason: Buffer) => {
      const description = reason.toString() || "no reason provided";
      console.log("WebSocket closed with code " + code + " (" + description + ").");
    });

    this.websocket.on("error", (error: Error) => {
      console.error("WebSocket error:", error);
    });
  }

  subscribeTweets(handler: TweetSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }

  disconnect(code?: number) {
    if (
      this.websocket.readyState === WebSocket.OPEN ||
      this.websocket.readyState === WebSocket.CONNECTING
    ) {
      this.websocket.close(code);
    }
  }

  private handleMessage(rawData: RawData, isBinary: boolean): void {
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
      void this.archiveMessage(JSON.stringify(event, null, 2));
      this.notifyTweetSubscribers(event);
      return;
    }

    if (this.isPingEvent(event)) {
      return;
    }

    void this.archiveMessage(JSON.stringify(event, null, 2));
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

  private logEvent(event: TwitterApiEvent): void {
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
