import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

import { type } from 'arktype';

dotenv.config();

const envSchema = type({
  DISCORD_DEBUG_WEBHOOK_URL: 'string',
});

const parsedEnv = envSchema({
  DISCORD_DEBUG_WEBHOOK_URL: process.env['DISCORD_DEBUG_WEBHOOK_URL'],
});

if (parsedEnv instanceof type.errors) {
  console.error('Invalid environment configuration.');
  console.error(parsedEnv.summary);
  process.exitCode = 1;
  throw new Error(parsedEnv.summary);
}

const { DISCORD_DEBUG_WEBHOOK_URL: debugWebhookUrl } = parsedEnv;

/**
 * Sends a raw webhook payload with embeds for either images or a video.
 * Discord allows up to 4 images in a 2x2 grid if they share the same URL.
 * Discord usually only renders one playable video player per message.
 * 
 * @param images Array of image URLs (up to 4).
 * @param videos Array of video URLs (up to 1).
 */
export async function sendMediaWebhook(images: string[] = [], videos: string[] = []) {
  const webhookUrl = debugWebhookUrl;

  if (!webhookUrl) {
    console.error('Missing Discord webhook URL in environment variables.');
    return;
  }

  if (images.length === 0 && videos.length === 0) {
    console.log('No media provided to send.');
    return;
  }

  const embeds: any[] = [];
  
  // A shared URL is strictly required for Discord to group multiple images into a grid.
  const sharedUrl = 'https://polymarket.com'; 

  if (images.length > 0) {
    const imagesToSend = images.slice(0, 4);
    
    if (images.length > 4) {
      console.warn(`Only the first 4 images will be sent (provided: ${images.length}).`);
    }

    imagesToSend.forEach((imageUrl) => {
      embeds.push({
        url: sharedUrl, // This groups them together
        // Only add a title to the first embed so it's not repeated for every image
        // title: index === 0 ? 'Media Embed Demonstration' : undefined,
        title: 'Media Embed Demonstration',
        description: 'Media Embed Demonstration',
        image: {
          url: imageUrl,
        },
      });
    });
  } else if (videos.length > 0) {
    const videoUrl = videos[0];
    
    if (videos.length > 1) {
      console.warn(`Only the first video will be utilized (provided: ${videos.length}).`);
    }

    embeds.push({
      title: 'Video Embed Demonstration',
      video: {
        url: videoUrl,
      },
    });
  }

  const payload = { embeds };

  console.log(`Sending payload: \n${JSON.stringify(payload, null, 2)}`);

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
        console.error(`Error sending webhook: ${response.status} ${response.statusText}`);
        const responseText = await response.text();
        console.error(responseText);
    } else {
        console.log('Webhook sent successfully!');
    }
  } catch (error) {
    console.error('Fetch error:', error);
  }
}

const __filename = fileURLToPath(import.meta.url);

// Execute test code if run directly via tsx/node
if (process.argv[1] && process.argv[1] === __filename) {
  const runTest = async () => {
    // 4 sample images to demonstrate the shared URL 2x2 grid trick
    // const testImages: string[] = [
    //   'https://picsum.photos/seed/polymarket1/400/300',
    //   'https://picsum.photos/seed/polymarket2/400/300',
    //   'https://picsum.photos/seed/polymarket3/400/300',
    //   'https://picsum.photos/seed/polymarket4/400/300'
    // ];
    
    // console.log('--- Testing Multiple Images Grid ---');
    // await sendMediaWebhook(testImages.slice(0, 1), []);
    // await sendMediaWebhook(testImages.slice(0, 3), []);
    // await sendMediaWebhook(testImages, []);
    await sendMediaWebhook(['https://pbs.twimg.com/media/HCMLVa4XkAA43OT.jpg', 'https://t.co/Q1UAjyoQtt'], []);


    console.log('\n--- Testing Video URLs ---');
    
    const testVideos: string[] = [
        // 'https://pic.twitter.com/uBhemv2kYg',
    //   'https://t.co/PmAQ93s4DF',
    //   'https://twitter.com/nexta_tv/status/2027713631014604897/video/1',
    //   'https://video.twimg.com/amplify_video/2027713391502974976/pl/CaPcybtJxx4ZBtSM.m3u8?tag=21',
    //   'https://video.twimg.com/amplify_video/2027713391502974976/vid/avc1/480x270/jiOygyOrEZh6gZpL.mp4?tag=21',
    //   'https://video.twimg.com/amplify_video/2027713391502974976/vid/avc1/1920x1080/CrRg2Lxj1tkYcrAx.mp4?tag=21'
    ];

    for (const [index, videoUrl] of testVideos.entries()) {
      console.log(`\nTesting Video ${index + 1}: ${videoUrl}`);
      await sendMediaWebhook([], [videoUrl]);
    }
  };
  
  runTest().catch(console.error);
}
