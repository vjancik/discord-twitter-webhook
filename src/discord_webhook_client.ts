import { type DiscordMessagePayload } from './discord_types.js';

export class DiscordWebhookClient {
  constructor(private readonly webhookUrl: string) {
    if (webhookUrl.length === 0) {
      throw new Error('Discord webhook URL is required.');
    }
  }

  private async delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private parseSecondsHeader(value: string | null): number | undefined {
    if (!value) {
      return undefined;
    }

    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return undefined;
    }

    return Math.max(0, Math.ceil(parsed * 1000));
  }

  private async getRetryDelayMs(response: Response): Promise<number> {
    const retryAfter = this.parseSecondsHeader(response.headers.get('retry-after'));
    const resetAfter = this.parseSecondsHeader(
      response.headers.get('x-ratelimit-reset-after'),
    );

    const headerDelays = [retryAfter, resetAfter].filter(
      (value): value is number => value !== undefined,
    );

    if (headerDelays.length > 0) {
      return Math.min(...headerDelays);
    }

    try {
      const bodyText = await response.text();
      const parsedBody = JSON.parse(bodyText) as { retry_after?: number };
      if (
        typeof parsedBody.retry_after === 'number' &&
        Number.isFinite(parsedBody.retry_after) &&
        parsedBody.retry_after >= 0
      ) {
        return Math.max(0, Math.ceil(parsedBody.retry_after * 1000));
      }
    } catch {
      // Ignore body parsing issues and fall back to the default delay.
    }

    return 1000;
  }

  async send(payload: DiscordMessagePayload): Promise<void> {
    if (!payload.content && (!payload.embeds || payload.embeds.length === 0)) {
      throw new Error('Discord message payload requires content or embeds.');
    }

    while (true) {
      const response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      if (response.ok) {
        return;
      }

      if (response.status === 429) {
        const retryDelayMs = await this.getRetryDelayMs(response);
        await this.delay(retryDelayMs);
        continue;
      }

      const errorText = await response.text();
      throw new Error(
        'Discord webhook responded with ' +
          response.status +
          ' ' +
          response.statusText +
          ': ' +
          errorText,
      );
    }
  }
}
