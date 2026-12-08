import { FastifyInstance } from 'fastify';
import { color, white } from 'console-log-colors';
import Mail from '../mail';
import Push from '../push';
import WebPush, { validateSubscription } from '../webPush';
import Suggestion, { ORDER_IN_PRODUCTION } from '../suggestion';
import Designer from '../designer';
import { parseLineId } from '../lineOwner';
import DesignScreen from '../designScreen';
import Reviews from '../reviews';
import AudioClient from '../audio';
import Generator from '../generator';
import Data from '../data';
import Utils from '../utils';
import Logger from '../logger';
import Mollie from '../mollie';
import Cache from '../cache';
import Shipping from '../shipping';
import { ChatService } from '../chat';
import PushoverClient from '../pushover';
import Promotional from '../promotional';
import { PromotionalReview } from '../promotionalReview';
import CalendarService from '../calendarService';
import { FONTS } from '../fonts';
import GoogleFonts, { familyToCss } from '../googleFonts';
import { sendCatalogue } from '../http-cache';
import { BACKGROUNDS } from '../backgrounds';
import {
  BOX_PRICE,
  BOX_MAX_CARDS,
  BOX_TIER_PRICES,
  EXTRA_TRACK_TIERS,
  MAX_CARDS,
  MAX_CARDS_PHYSICAL,
  APP_DESIGN_PRICE,
  PRICE_TABLE_QUANTITIES,
  productTakesQuantity,
  BASE64_IMAGE_BODY_LIMIT,
} from '../config/constants';
import {
  CardProduct,
  cardPrice,
  priceTokenNames,
  priceTokenValues,
} from '../priceTokens';
import Upgrade, { pickBoxDesignFields } from '../upgrade';
import { PLAYLIST_NOT_EDITABLE, tierFitsRoom } from '../extraTracksRoom';
import PrismaInstance from '../prisma';
import { registerAppPaymentReturn } from '../appPaymentReturn';
import { QRGAMES_UPGRADE_PRICE } from '../game';
import { STORE_PRODUCTS } from '../storeProducts';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { chatToken, isChatToken, parseChatId } from '../chatToken';

export default async function publicRoutes(fastify: FastifyInstance) {
  const mail = Mail.getInstance();
  const push = Push.getInstance();
  const webPush = WebPush.getInstance();
  const suggestion = Suggestion.getInstance();
  const designer = Designer.getInstance();
  const reviews = Reviews.getInstance();
  const audio = AudioClient.getInstance();
  const generator = Generator.getInstance();
  const data = Data.getInstance();
  const utils = new Utils();
  const logger = new Logger();
  const mollie = new Mollie();
  const cache = Cache.getInstance();
  const shipping = Shipping.getInstance();
  const chatService = new ChatService();
  const promotional = Promotional.getInstance();
  const calendar = CalendarService.getInstance();

  // Occasion landing pages (per language). Public, SSR-consumed, Redis-cached.
  fastify.get('/occasions/:locale', async (request: any, reply: any) => {
    try {
      const { locale } = request.params;
      const cacheKey = `occasions_list_v1_${locale}`;
      const cached = await cache.get(cacheKey);
      if (cached) return { success: true, occasions: JSON.parse(cached) };
      const occasions = await calendar.listOccasions(locale);
      await cache.set(cacheKey, JSON.stringify(occasions), 86400);
      return { success: true, occasions };
    } catch (e: any) {
      logger.log(color.red.bold(`/occasions error: ${e.message || e}`));
      return reply.status(500).send({ success: false, error: 'Failed' });
    }
  });

  fastify.get('/occasions/:locale/:slug', async (request: any, reply: any) => {
    try {
      const { locale, slug } = request.params;
      const cacheKey = `occasion_v1_${locale}_${slug}`;
      const cached = await cache.get(cacheKey);
      if (cached) return JSON.parse(cached);
      const result = await calendar.getOccasionLanding(locale, slug);
      if (!result.success) return reply.status(404).send(result);
      await cache.set(cacheKey, JSON.stringify(result), 86400);
      return result;
    } catch (e: any) {
      logger.log(color.red.bold(`/occasions/:slug error: ${e.message || e}`));
      return reply.status(500).send({ success: false, error: 'Failed' });
    }
  });

  // Pricing constants endpoint
  fastify.get('/api/pricing', async (_request: any, reply: any) => {
    reply.send({
      boxUnitPrice: BOX_PRICE,
      boxMaxCards: BOX_MAX_CARDS,
      boxTierPrices: BOX_TIER_PRICES,
      gamesUnitPrice: QRGAMES_UPGRADE_PRICE,
      appDesignUnitPrice: APP_DESIGN_PRICE,
      // Card caps. The frontend mirrors these as fallbacks but treats the
      // values served here as authoritative.
      maxCardsPhysical: MAX_CARDS_PHYSICAL,
      maxCardsDigital: MAX_CARDS,
      // What the scan app sells through the App Store / Google Play, so it
      // knows which products to load (prices come from the store itself).
      storeProducts: STORE_PRODUCTS.map(({ id, maxCards, games, appDesign }) => ({
        id,
        maxCards,
        games,
        appDesign,
      })),
    });
  });

  // Price examples for the pricing page: one row per sample deck size with
  // the PDF, sheets and printed-card totals in EUR. The page used to expose
  // these figures only through its calculator, so a crawler saw exactly one
  // price. Each cell is an order.getOrderType() call (itself cached per
  // quantity); the finished table is cached for an hour so the SSR pass
  // costs a single request.
  fastify.get('/api/pricing/tiers', async (_request: any, reply: any) => {
    const cacheKey = 'pricingTiers_v3';
    const cached = await cache.get(cacheKey);
    if (cached) {
      return reply.send(JSON.parse(cached));
    }

    // A size above a product's cap (printed cards and sheets stop at
    // MAX_CARDS_PHYSICAL) has no price: null, not an error.
    const priceFor = async (
      quantity: number,
      product: CardProduct
    ): Promise<number | null> => {
      if (!productTakesQuantity(product, quantity)) return null;
      try {
        return await cardPrice(quantity, product);
      } catch (e: any) {
        logger.log(
          color.red.bold(`/api/pricing/tiers error: ${e.message || e}`)
        );
        return null;
      }
    };

    const rows: Array<{
      quantity: number;
      digital: number | null;
      sheets: number | null;
      physical: number | null;
    }> = [];
    for (const quantity of PRICE_TABLE_QUANTITIES) {
      const [digital, sheets, physical] = await Promise.all([
        priceFor(quantity, 'digital'),
        priceFor(quantity, 'sheets'),
        priceFor(quantity, 'physical'),
      ]);
      rows.push({ quantity, digital, sheets, physical });
    }

    const payload = { success: true, data: { currency: 'EUR', rows } };
    const complete = rows.every((row) =>
      (['digital', 'sheets', 'physical'] as const).every(
        (product) => row[product] || !productTakesQuantity(product, row.quantity)
      )
    );
    if (complete) {
      await cache.set(cacheKey, JSON.stringify(payload), 3600);
    }
    return reply.send(payload);
  });

  // Every named price (src/priceTokens.ts) in EUR, for the blog price tokens:
  // the site converts and formats them in the visitor's currency.
  fastify.get('/api/pricing/tokens', async (_request: any, reply: any) => {
    const cacheKey = 'priceTokens_v2';
    const cached = await cache.get(cacheKey);
    if (cached) {
      return reply.send(JSON.parse(cached));
    }
    const prices = await priceTokenValues();
    const payload = { success: true, data: { currency: 'EUR', prices } };
    if (Object.keys(prices).length === priceTokenNames().length) {
      await cache.set(cacheKey, JSON.stringify(payload), 3600);
    }
    return reply.send(payload);
  });

  // Chat init endpoint - creates or resumes chat session
  fastify.post('/chat/init', async (request: any, reply: any) => {
    try {
      const { email, recaptchaToken, existingChatId, chatToken: chatTokenParam } = request.body || {};

      // Verify reCAPTCHA
      const { isHuman } = await utils.verifyRecaptcha(recaptchaToken);
      if (!isHuman) {
        return reply.status(400).send({ success: false, error: 'reCAPTCHA verification failed' });
      }

      // Validate email
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!email || !emailRegex.test(email)) {
        return reply.status(400).send({ success: false, error: 'Valid email required' });
      }

      if (typeof email !== 'string' || email.length > 255) {
        return reply.status(400).send({ success: false, error: 'Valid email required' });
      }

      // Resume a chat only for the browser that holds its token (chatToken.ts):
      // the id is a counted number. Without the token the visitor starts a
      // new chat, as after a deleted one.
      const resumeId = parseChatId(existingChatId);
      if (resumeId !== null) {
        const existingChat = isChatToken(resumeId, chatTokenParam)
          ? await chatService.getChat(resumeId)
          : null;
        if (existingChat) {
          const hasMessages = await chatService.chatHasMessages(resumeId);
          return reply.send({
            success: true,
            chatId: existingChat.id,
            chatToken: chatToken(existingChat.id),
            username: existingChat.username,
            hasMessages,
            supportNeeded: existingChat.supportNeeded,
            hijacked: existingChat.hijacked
          });
        } else {
          // Chat was deleted, inform client to reset
          return reply.send({
            success: true,
            chatDeleted: true,
            message: 'Previous chat was deleted'
          });
        }
      }

      // Create new chat
      const chatId = await chatService.createChat(email);
      const username = email.split('@')[0];

      return reply.send({
        success: true,
        chatId,
        chatToken: chatToken(chatId),
        username,
        hasMessages: false,
        supportNeeded: false,
      });
    } catch (error) {
      logger.log(`Error in /chat/init: ${(error as Error).message}`);
      return reply.status(500).send({ success: false, error: 'Failed to initialize chat' });
    }
  });

  // Clear chat messages for user (soft delete)
  fastify.post('/chat/clear', async (request: any, reply: any) => {
    try {
      const chatId = parseChatId(request.body?.chatId);
      if (chatId === null || !isChatToken(chatId, request.body?.chatToken)) {
        return reply.status(400).send({ success: false, error: 'Chat ID required' });
      }
      await chatService.clearChatForUser(chatId);
      return reply.send({ success: true });
    } catch (error) {
      logger.log(`Error in /chat/clear: ${(error as Error).message}`);
      return reply.status(500).send({ success: false, error: 'Failed to clear chat' });
    }
  });

  // Mark chat as needing support
  fastify.post('/chat/support-needed', async (request: any, reply: any) => {
    try {
      const chatId = parseChatId(request.body?.chatId);
      if (chatId === null || !isChatToken(chatId, request.body?.chatToken)) {
        return reply.status(400).send({ success: false, error: 'Chat ID required' });
      }
      await chatService.markSupportNeeded(chatId);

      // Send Pushover notification
      const pushover = new PushoverClient();
      pushover.sendMessage({
        title: 'QRSong Chat Support',
        message: `Chat #${chatId} needs support`,
      }, request.clientIp);

      return reply.send({ success: true });
    } catch (error) {
      logger.log(`Error in /chat/support-needed: ${(error as Error).message}`);
      return reply.status(500).send({ success: false, error: 'Failed to mark support needed' });
    }
  });

  // The scan app's links: a card scanned with the phone's camera opens the app
  // when it is installed (iOS universal links, Android App Links), else the
  // onboarding page. Both files are at the repo root; served as is, no redirect.
  const appLinkFiles: Record<string, string> = {
    '/.well-known/apple-app-site-association': 'apple-app-site-association',
    '/.well-known/assetlinks.json': 'assetlinks.json',
  };
  for (const [route, file] of Object.entries(appLinkFiles)) {
    fastify.get(route, async (_request, reply) => {
      const filePath = path.join(process.env['APP_ROOT'] as string, '..', file);
      try {
        const fileContent = await fs.readFile(filePath, 'utf-8');
        reply.header('Content-Type', 'application/json').send(fileContent);
      } catch (error) {
        reply.status(404).send({ error: 'File not found' });
      }
    });
  }

  // Mollie's way back to the scan app after a printed order: an app link
  registerAppPaymentReturn(fastify);

  // Robots.txt
  fastify.get('/robots.txt', async (_request, reply) => {
    try {
      const robotsContent =
        'User-agent: Googlebot\nDisallow:\nUser-agent: Googlebot-image\nDisallow:';

      reply.header('Content-Type', 'text/plain').send(robotsContent);
    } catch (error) {
      reply.status(500).send('Error serving robots.txt');
    }
  });

  // Channable product feed.
  //
  // Channable imports products by fetching a data file from a URL once a day
  // (it has no API to push products into), so this is the URL the agency
  // configures as the import source. `?country=` serves that country's slice
  // for a per-country Channable project; without it you get every market.
  //
  // A wrong or missing token 404s rather than 401s so the endpoint does not
  // advertise its own existence to anyone poking at the API.
  fastify.get('/channable/feed.csv', async (request: any, reply: any) => {
    const expectedToken = process.env['CHANNABLE_FEED_TOKEN'];
    if (!expectedToken || request.query?.token !== expectedToken) {
      return reply.status(404).send({ error: 'Not found' });
    }

    try {
      const { channable } = await import('../channable');

      const requested = (request.query?.country || '').toUpperCase();
      if (requested && !channable.getFeedCountries().includes(requested)) {
        return reply.status(404).send({ error: 'Unknown country' });
      }
      const country = requested || undefined;

      // Build inline only when nothing has been built yet (first boot). After
      // that the 5 AM cron keeps it fresh — a full build is far too slow to
      // run inside Channable's fetch.
      if (!(await channable.feedExists(country))) {
        await channable.generateFeed();
      }

      const feedContent = await fs.readFile(channable.getFeedPath(country));
      const fileName = country ? `qrsong_feed_${country}.csv` : 'qrsong_feed.csv';

      reply.header('Content-Disposition', `attachment; filename=${fileName}`);
      reply.type('text/csv; charset=utf-8');
      return reply.send(feedContent);
    } catch (error: any) {
      logger.log(color.red.bold(`Channable feed failed: ${error}`));
      return reply.status(500).send({ error: 'Failed to build feed' });
    }
  });

  // Conta  ct form
  fastify.post('/contact', async (request: any, _reply) => {
    return await mail.sendContactForm(request.body, request.clientIp);
  });

  // Test endpoint. The server's private IP is left out in production, where
  // it would tell anyone on the internet about the internal network.
  fastify.get('/test', async (request: any, _reply) => {
    if (process.env['ENVIRONMENT'] === 'production') {
      return { success: true, version: '1.0.0' };
    }
    const interfaces = os.networkInterfaces();
    let localIp = 'Not found';
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name]!) {
        if (iface.family === 'IPv4' && !iface.internal) {
          localIp = iface.address;
          break;
        }
      }
    }

    return { success: true, localIp, version: '1.0.0' };
  });

  // Newsletter unsubscribe
  fastify.get('/unsubscribe/:hash', async (request: any, reply) => {
    const result = await mail.unsubscribe(request.params.hash);
    if (result) {
      reply.send({ success: true, message: 'Successfully unsubscribed' });
    } else {
      reply
        .status(400)
        .send({ success: false, message: 'Invalid unsubscribe link' });
    }
  });

  // Push notification registration
  fastify.post('/push/register', async (request: any, reply: any) => {
    const { token, type } = request.body;
    if (!token || !type) {
      reply.status(400).send({ error: 'Invalid request' });
      return;
    }

    await push.addToken(token, type);
    reply.send({ success: true });
  });

  // Web push for the site's web scanner (see webPush.ts). The key is public
  // by design: the browser needs it to subscribe.
  fastify.get('/push/web/key', async (_request: any, reply: any) => {
    const key = webPush.publicKey();
    if (!key) {
      reply.status(404);
      return { success: false, error: 'web_push_off' };
    }
    return { success: true, key };
  });

  fastify.post('/push/web/subscribe', async (request: any, reply: any) => {
    const ip = utils.resolveTrustedClientIp(request);
    try {
      // A browser subscribes once and renews now and then; far more than this
      // from one address is someone filling the table.
      if ((await cache.increment(`web_push_sub_rl:${ip}`, 3600)) > 30) {
        reply.status(429);
        return { success: false, error: 'rate_limited' };
      }
    } catch {
      // Redis down: still accept the subscription
    }
    const subscription = validateSubscription(request.body?.subscription);
    if (!subscription) {
      reply.status(400);
      return { success: false, error: 'invalid_subscription' };
    }
    const locale = typeof request.body?.locale === 'string' ? request.body.locale : null;
    await webPush.subscribe(subscription, locale);
    return { success: true };
  });

  fastify.post('/push/web/unsubscribe', async (request: any, reply: any) => {
    const endpoint = request.body?.endpoint;
    if (typeof endpoint !== 'string' || endpoint.length > 2048) {
      reply.status(400);
      return { success: false, error: 'invalid_endpoint' };
    }
    await webPush.unsubscribe(endpoint);
    return { success: true };
  });

  // Reviews
  fastify.get(
    '/reviews/:locale/:amount/:landingPage',
    async (request: any, _reply) => {
      // `?apps=1` adds the App Store and Google Play reviews (4 stars and up).
      // Only the reviews page asks for them; everywhere else is Trustpilot only.
      return await reviews.getReviews({
        locale: request.params.locale,
        amount: parseInt(request.params.amount) || 0,
        landingPage: utils.parseBoolean(request.params.landingPage),
        includeApps: utils.parseBoolean(request.query?.apps),
      });
    }
  );

  fastify.get('/reviews_details', async (_request: any, _reply) => {
    return await reviews.getScores();
  });

  // User suggestions
  fastify.get(
    '/usersuggestions/:paymentId/:userHash/:playlistId',
    async (request: any, reply) => {
      const suggestions = await suggestion.getUserSuggestions(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId
      );
      return { success: true, data: suggestions };
    }
  );

  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId',
    async (request: any, reply) => {
      const {
        trackId,
        name,
        artist,
        year,
        extraNameAttribute,
        extraArtistAttribute,
      } = request.body;

      if (!trackId || !name || !artist || !year) {
        reply
          .status(400)
          .send({ success: false, error: 'Missing required fields' });
        return;
      }

      // { success, error? }: error is ORDER_IN_PRODUCTION once the line's
      // cards are at the printer
      return await suggestion.saveUserSuggestion(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        trackId,
        {
          name,
          artist,
          year,
          extraNameAttribute,
          extraArtistAttribute,
        }
      );
    }
  );

  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/submit',
    async (request: any, reply) => {
      return await suggestion.submitUserSuggestions(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        request.clientIp
      );
    }
  );

  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/apply-design',
    async (request: any, reply) => {
      return await suggestion.applyDesignChanges(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        request.clientIp
      );
    }
  );

  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/extend',
    async (request: any, reply) => {
      return await suggestion.extendPrinterDeadline(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId
      );
    }
  );

  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/reload',
    async (request: any, reply) => {
      const result = await suggestion.reloadPlaylist(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId
      );
      return result;
    }
  );

  fastify.post(
    '/usersuggestions/:paymentId/:userHash/regenerate',
    async (request: any, reply) => {
      const result = await suggestion.regenerateAndMail(
        request.params.paymentId,
        request.params.userHash
      );
      return result;
    }
  );

  fastify.delete(
    '/usersuggestions/:paymentId/:userHash/:playlistId/:trackId',
    async (request: any, reply) => {
      const success = await suggestion.deleteUserSuggestion(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        parseInt(request.params.trackId)
      );
      return { success };
    }
  );

  // Designer upload
  fastify.post('/designer/upload/:type', { bodyLimit: BASE64_IMAGE_BODY_LIMIT }, async (request: any, reply) => {
    const { image, filename, hideCircle, qrBackgroundType, kind } = request.body;
    const { type } = request.params;

    if (!image) {
      reply.status(400).send({ success: false, error: 'No image provided' });
      return;
    }

    // Tag uploads so the log makes clear whether they come from the card or
    // box designer. Defaults to 'card' for safety / backwards compatibility.
    const uploadKind: 'card' | 'box' = kind === 'box' ? 'box' : 'card';

    let result = { success: false };

    if (type == 'background') {
      // Convert hideCircle to qrBackgroundType for backward compatibility
      const backgroundType =
        qrBackgroundType || (hideCircle ? 'none' : 'square');
      result = await designer.uploadBackgroundImage(
        image,
        filename,
        backgroundType,
        uploadKind
      );
    } else if (type == 'backgroundBack') {
      // Upload background for the back side of cards
      const backgroundType = qrBackgroundType || 'square';
      result = await designer.uploadBackgroundBackImage(
        image,
        filename,
        backgroundType,
        uploadKind
      );
    } else if (type == 'logo') {
      result = await designer.uploadLogoImage(image, filename, uploadKind);
    }
    return result;
  });

  // Hitster screen of one picked image, while designing (src/designScreen.ts)
  fastify.post(
    '/designer/screen',
    { bodyLimit: 1_500_000 },
    async (request: any) => {
      const { image, filename, type } = request.body || {};
      return DesignScreen.getInstance().screen({ image, filename, type }, request.clientIp);
    }
  );

  // Get card design for user suggestions. An order can hold the playlist more
  // than once (cards and sheets): ?lineId= picks one line, ?type=&subType= one
  // kind; without them the line with the lowest id.
  fastify.get(
    '/usersuggestions/:paymentId/:userHash/:playlistId/design',
    async (request: any, reply) => {
      const { paymentId, userHash, playlistId } = request.params;
      const query = request.query ?? {};
      let lineId: number | undefined;
      try {
        lineId = parseLineId(query.lineId);
      } catch (error: any) {
        reply.status(400).send({ success: false, error: error.message });
        return;
      }

      const result = await designer.getCardDesign(
        paymentId,
        userHash,
        playlistId,
        {
          lineId,
          type: typeof query.type === 'string' ? query.type : undefined,
          subType: typeof query.subType === 'string' ? query.subType : undefined,
        }
      );

      if (!result.success) {
        reply.status(404).send(result);
        return;
      }

      return result;
    }
  );

  // Update card design for user suggestions
  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/design',
    async (request: any, reply) => {
      const { paymentId, userHash, playlistId } = request.params;
      const {
        type = 'physical',
        subType = 'none',
        background,
        logo,
        emoji,
        hideCircle,
        qrBackgroundType,
        qrColor,
        qrBackgroundColor,
        qrLogo,
        qrLogoScale,
        selectedFont,
        selectedFontSize,
        doubleSided,
        eco,
        backgroundFrontType,
        backgroundFrontColor,
        useFrontGradient,
        gradientFrontColor,
        gradientFrontDegrees,
        gradientFrontPosition,
        backgroundBack,
        backgroundBackType,
        backgroundBackColor,
        fontColor,
        useGradient,
        gradientBackgroundColor,
        gradientDegrees,
        gradientPosition,
        frontOpacity,
        backOpacity,
        extraDesigns,
      } = request.body;
      // Exactly this line when the caller knows it (the dashboard, the qrsong
      // toolkit); type and subType alone take the lowest id of that kind
      let lineId: number | undefined;
      try {
        lineId = parseLineId(request.body?.lineId);
      } catch (error: any) {
        reply.status(400).send({ success: false, error: error.message });
        return;
      }

      // The cards are at the printer: a design saved now would never be
      // printed (src/suggestion.ts, ORDER_IN_PRODUCTION)
      if (
        await suggestion.cardDesignInProduction(
          paymentId,
          userHash,
          playlistId,
          type,
          subType,
          lineId
        )
      ) {
        reply
          .status(409)
          .send({ success: false, error: ORDER_IN_PRODUCTION });
        return;
      }

      const success = await designer.updateCardDesign(
        paymentId,
        userHash,
        playlistId,
        type,
        subType,
        {
          background,
          logo,
          emoji,
          hideCircle,
          qrBackgroundType,
          qrColor,
          qrBackgroundColor,
          qrLogo,
          qrLogoScale,
          selectedFont,
          selectedFontSize,
          doubleSided,
          eco,
          backgroundFrontType,
          backgroundFrontColor,
          useFrontGradient,
          gradientFrontColor,
          gradientFrontDegrees,
          gradientFrontPosition,
          backgroundBack,
          backgroundBackType,
          backgroundBackColor,
          fontColor,
          useGradient,
          gradientBackgroundColor,
          gradientDegrees,
          gradientPosition,
          frontOpacity,
          backOpacity,
          extraDesigns,
        },
        lineId
      );

      if (!success) {
        reply
          .status(403)
          .send({ success: false, error: 'Unauthorized or invalid request' });
        return;
      }

      return { success };
    }
  );

  // ===== User-suggestions upgrade endpoints =====
  // These are authenticated by paymentId + userHash (no JWT required) so the
  // email link "just works." They mirror /api/box/* but live on this page
  // rather than /my-account.

  const upgrade = Upgrade.getInstance();

  // Box: get saved design (no JWT — userHash-authenticated)
  fastify.get(
    '/usersuggestions/:paymentId/:userHash/:playlistId/box/design',
    async (request: any, reply: any) => {
      try {
        const { paymentId, userHash, playlistId } = request.params;
        const ctx = await upgrade.verifyUserHash(paymentId, userHash, playlistId);
        if (!ctx) {
          return reply.status(403).send({ success: false, error: 'Unauthorized' });
        }
        return reply.send({
          success: true,
          design: pickBoxDesignFields(ctx.php),
        });
      } catch (error: any) {
        logger.log(`Error in GET /usersuggestions/.../box/design: ${error.message}`);
        return reply.status(500).send({ success: false, error: 'Failed to load box design' });
      }
    }
  );

  // Box: save design (without payment) — only allowed when box is already enabled
  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/box/design',
    async (request: any, reply: any) => {
      try {
        const { paymentId, userHash, playlistId } = request.params;
        const { boxDesign } = request.body || {};
        const ctx = await upgrade.verifyUserHash(paymentId, userHash, playlistId);
        if (!ctx) {
          return reply.status(403).send({ success: false, error: 'Unauthorized' });
        }
        if (!ctx.php.boxEnabled) {
          return reply.status(400).send({
            success: false,
            error: 'Box is not yet enabled for this order',
          });
        }
        if (!boxDesign) {
          return reply.status(400).send({ success: false, error: 'Missing boxDesign' });
        }
        await PrismaInstance.getInstance().paymentHasPlaylist.update({
          where: { id: ctx.php.id },
          data: pickBoxDesignFields(boxDesign),
        });
        return reply.send({ success: true });
      } catch (error: any) {
        logger.log(`Error in POST /usersuggestions/.../box/design: ${error.message}`);
        return reply.status(500).send({ success: false, error: 'Failed to save box design' });
      }
    }
  );

  // Box: calculate price (EUR). Quantity is derived server-side from the
  // playlist's track count — clients do not supply it.
  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/box/calculate-price',
    async (request: any, reply: any) => {
      try {
        const { paymentId, userHash, playlistId } = request.params;
        const ctx = await upgrade.verifyUserHash(paymentId, userHash, playlistId);
        if (!ctx) {
          return reply.status(403).send({ success: false, error: 'Unauthorized' });
        }
        if (ctx.php.type !== 'physical') {
          return reply.status(400).send({
            success: false,
            error: 'Gift box is only available for physical orders',
          });
        }
        const price = await upgrade.calculateBoxUpgradePrice(ctx.php, ctx.payment);
        return reply.send({ success: true, ...price });
      } catch (error: any) {
        logger.log(`Error in POST /usersuggestions/.../box/calculate-price: ${error.message}`);
        return reply.status(500).send({ success: false, error: 'Failed to calculate price' });
      }
    }
  );

  // Box: create Mollie upgrade payment. No design is collected at this
  // step — the user designs the box AFTER unlocking it (post-payment).
  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/box/upgrade-payment',
    async (request: any, reply: any) => {
      try {
        const { paymentId, userHash, playlistId } = request.params;
        const { locale, currency, digital } = request.body || {};
        const ctx = await upgrade.verifyUserHash(paymentId, userHash, playlistId);
        if (!ctx) {
          return reply.status(403).send({ success: false, error: 'Unauthorized' });
        }
        if (ctx.php.type !== 'physical') {
          return reply.status(400).send({
            success: false,
            error: 'Gift box is only available for physical orders',
          });
        }

        const price = await upgrade.calculateBoxUpgradePrice(ctx.php, ctx.payment);

        // Persist the derived quantity now. Design will be added post-payment
        // via POST /usersuggestions/.../box/design once boxEnabled is true.
        await PrismaInstance.getInstance().paymentHasPlaylist.update({
          where: { id: ctx.php.id },
          data: { boxQuantity: price.boxQuantity },
        });

        const userLocale = locale || ctx.payment.locale || 'en';
        const digitalSegment = digital === undefined || digital === null
          ? '0'
          : String(parseInt(digital) || 0);
        const result = await mollie.createUpgradePayment({
          amountEur: price.totalEur,
          requestedCurrency: currency || ctx.payment.currency || 'EUR',
          description:
            price.totalBoxes > 1
              ? `Gift Box (${price.totalBoxes}x) - ${ctx.playlist.name}`
              : `Gift Box - ${ctx.playlist.name}`,
          locale: userLocale,
          redirectUrl: `${process.env['FRONTEND_URI']}/${userLocale}/usersuggestions/${paymentId}/${userHash}/${playlistId}/${digitalSegment}?upgrade=box_success`,
          metadata: {
            type: 'box_upgrade',
            paymentHasPlaylistId: ctx.php.id.toString(),
            userId: ctx.user.id.toString(),
            originalPaymentId: ctx.payment.paymentId,
            shippingCost: '0',
            // Tiered (discounted) per-box price and the TOTAL box count
            // (boxesPerSet * amount). The webhook records boxPrice as
            // unitPrice * quantity, so this keeps the recorded line total in
            // step with what Mollie actually charges (price.totalEur).
            boxPrice: price.boxUnitPriceEur.toString(),
            quantity: price.totalBoxes.toString(),
            source: 'usersuggestions',
          },
          clientIp: request.clientIp,
        });

        return reply.send({ success: true, paymentUrl: result.checkoutUrl });
      } catch (error: any) {
        logger.log(`Error in POST /usersuggestions/.../box/upgrade-payment: ${error.message}`);
        console.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to create box upgrade payment',
        });
      }
    }
  );

  // Tracks: calculate price (EUR)
  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/tracks/calculate-price',
    async (request: any, reply: any) => {
      try {
        const { paymentId, userHash, playlistId } = request.params;
        const { extraTracks } = request.body || {};
        const ctx = await upgrade.verifyUserHash(paymentId, userHash, playlistId);
        if (!ctx) {
          return reply.status(403).send({ success: false, error: 'Unauthorized' });
        }
        if (ctx.php.type !== 'physical') {
          return reply.status(400).send({
            success: false,
            error: 'Track upgrade is only available for physical orders',
          });
        }
        // The cards are at the printer: extra ones would be paid for and
        // never printed (Upgrade.tracksUpgradeClosed)
        if (upgrade.tracksUpgradeClosed(ctx.payment)) {
          return reply
            .status(409)
            .send({ success: false, error: ORDER_IN_PRODUCTION });
        }
        const tier = parseInt(extraTracks);
        if (!(EXTRA_TRACK_TIERS as readonly number[]).includes(tier)) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid extraTracks tier',
          });
        }
        // Adding cards to an existing order must not push it past the
        // physical cap; generator.ts would trim the surplus after payment.
        if (tier > upgrade.remainingTrackCapacity(ctx.php)) {
          return reply.status(400).send({
            success: false,
            error: 'This tier would exceed the maximum number of cards',
            remainingTrackCapacity: upgrade.remainingTrackCapacity(ctx.php),
            availableTrackTiers: upgrade.availableTrackTiers(ctx.php),
          });
        }
        // A playlist the customer cannot add songs to (one of our featured
        // playlists, an AI playlist) only takes the cards its unpaid songs
        // fill; more would be paid for and stay empty (src/extraTracksRoom.ts)
        const extra = await upgrade.extraTracksForLine(ctx.php.id, ctx.user.id);
        if (!tierFitsRoom(tier, extra.extraTracksRoom)) {
          return reply.status(409).send({
            success: false,
            error: PLAYLIST_NOT_EDITABLE,
            extraTracksRoom: extra.extraTracksRoom,
            availableTrackTiers: upgrade.availableTrackTiers(
              ctx.php,
              extra.extraTracksRoom
            ),
          });
        }
        const price = await upgrade.calculateExtraTracksPrice(ctx.php, ctx.payment, tier);
        return reply.send({
          success: true,
          ...price,
          currentNumberOfTracks: ctx.php.numberOfTracks,
        });
      } catch (error: any) {
        logger.log(`Error in POST /usersuggestions/.../tracks/calculate-price: ${error.message}`);
        return reply.status(500).send({ success: false, error: 'Failed to calculate price' });
      }
    }
  );

  // Tracks: create Mollie upgrade payment
  fastify.post(
    '/usersuggestions/:paymentId/:userHash/:playlistId/tracks/upgrade-payment',
    async (request: any, reply: any) => {
      try {
        const { paymentId, userHash, playlistId } = request.params;
        const { extraTracks, locale, currency, digital } = request.body || {};
        const ctx = await upgrade.verifyUserHash(paymentId, userHash, playlistId);
        if (!ctx) {
          return reply.status(403).send({ success: false, error: 'Unauthorized' });
        }
        if (ctx.php.type !== 'physical') {
          return reply.status(400).send({
            success: false,
            error: 'Track upgrade is only available for physical orders',
          });
        }
        // The cards are at the printer: extra ones would be paid for and
        // never printed (Upgrade.tracksUpgradeClosed)
        if (upgrade.tracksUpgradeClosed(ctx.payment)) {
          return reply
            .status(409)
            .send({ success: false, error: ORDER_IN_PRODUCTION });
        }
        const tier = parseInt(extraTracks);
        if (!(EXTRA_TRACK_TIERS as readonly number[]).includes(tier)) {
          return reply.status(400).send({
            success: false,
            error: 'Invalid extraTracks tier',
          });
        }
        // Adding cards to an existing order must not push it past the
        // physical cap; generator.ts would trim the surplus after payment.
        if (tier > upgrade.remainingTrackCapacity(ctx.php)) {
          return reply.status(400).send({
            success: false,
            error: 'This tier would exceed the maximum number of cards',
            remainingTrackCapacity: upgrade.remainingTrackCapacity(ctx.php),
            availableTrackTiers: upgrade.availableTrackTiers(ctx.php),
          });
        }
        // A playlist the customer cannot add songs to (one of our featured
        // playlists, an AI playlist) only takes the cards its unpaid songs
        // fill; more would be paid for and stay empty (src/extraTracksRoom.ts)
        const extra = await upgrade.extraTracksForLine(ctx.php.id, ctx.user.id);
        if (!tierFitsRoom(tier, extra.extraTracksRoom)) {
          return reply.status(409).send({
            success: false,
            error: PLAYLIST_NOT_EDITABLE,
            extraTracksRoom: extra.extraTracksRoom,
            availableTrackTiers: upgrade.availableTrackTiers(
              ctx.php,
              extra.extraTracksRoom
            ),
          });
        }
        if (ctx.php.userConfirmedPrinting) {
          return reply.status(400).send({
            success: false,
            error: 'Cannot add tracks after order has been confirmed for printing',
          });
        }
        const price = await upgrade.calculateExtraTracksPrice(ctx.php, ctx.payment, tier);
        const userLocale = locale || ctx.payment.locale || 'en';
        const digitalSegment = digital === undefined || digital === null
          ? '0'
          : String(parseInt(digital) || 0);
        const result = await mollie.createUpgradePayment({
          amountEur: price.totalEur,
          requestedCurrency: currency || ctx.payment.currency || 'EUR',
          description: `+${tier} tracks - ${ctx.playlist.name}`,
          locale: userLocale,
          redirectUrl: `${process.env['FRONTEND_URI']}/${userLocale}/usersuggestions/${paymentId}/${userHash}/${playlistId}/${digitalSegment}?upgrade=tracks_success`,
          metadata: {
            type: 'tracks_upgrade',
            paymentHasPlaylistId: ctx.php.id.toString(),
            userId: ctx.user.id.toString(),
            originalPaymentId: ctx.payment.paymentId,
            extraTracks: tier.toString(),
            previousNumberOfTracks: (ctx.php.numberOfTracks || 0).toString(),
            // Box portion — populated only when the order has boxes enabled
            // and the new track total spills into another box. Webhook reads
            // these to bump boxQuantity / boxPrice after the payment clears.
            extraBoxes: price.extraBoxes.toString(),
            newBoxQuantity: price.newBoxQuantity.toString(),
            boxUnitPriceEur: price.boxUnitPriceEur.toString(),
            // What was charged, for the invoice the webhook sends: EUR,
            // cards and handling ex-VAT, boxes VAT-inclusive.
            extraTracksCostEur: price.extraTracksCostEur.toString(),
            handlingFeeEur: price.handlingFeeEur.toString(),
            boxesCostEur: price.boxesCostEur.toString(),
            totalEur: price.totalEur.toString(),
            taxRate: price.taxRate.toString(),
            source: 'usersuggestions',
          },
          clientIp: request.clientIp,
        });

        return reply.send({ success: true, paymentUrl: result.checkoutUrl });
      } catch (error: any) {
        logger.log(`Error in POST /usersuggestions/.../tracks/upgrade-payment: ${error.message}`);
        console.error(error);
        return reply.status(500).send({
          success: false,
          error: 'Failed to create tracks upgrade payment',
        });
      }
    }
  );

  // Development routes
  if (process.env['ENVIRONMENT'] == 'development') {
    // Test audio generation
    fastify.post('/test_audio', async (request: any, reply: any) => {
      try {
        const { prompt, instructions } = request.body as {
          prompt?: string;
          instructions?: string;
        };

        if (!prompt) {
          reply.status(400).send({
            success: false,
            error: 'Missing required field: prompt',
          });
          return;
        }

        const filePath = await audio.generateAudio(prompt, instructions);
        reply.send({
          success: true,
          message: `Audio generated successfully at ${filePath}`,
        });
      } catch (error) {
        logger.log(`Error in /test_audio route: ${(error as Error).message}`);
        reply
          .status(500)
          .send({ success: false, error: 'Failed to generate audio' });
      }
    });

    // Push notification test
    fastify.post('/push', async (request: any, reply: any) => {
      const { token, title, message } = request.body;
      await push.sendPushNotification(token, title, message);
      reply.send({ success: true });
    });

    // Generate order
    fastify.get('/generate/:paymentId', async (request: any, _reply) => {
      const userAgent = request.headers['user-agent'] || '';
      const jobId = await generator.queueGenerate(
        request.params.paymentId,
        request.clientIp,
        '',
        false,
        false,
        false,
        userAgent
      );
      return { success: true, jobId };
    });

    // Translate genres
    fastify.get('/dev/translate_genres', async (_request: any, reply: any) => {
      try {
        data.translateGenres();
        reply.send({
          success: true,
          message: 'Genre translation process started.',
        });
      } catch (error) {
        logger.log(
          `Error in /dev/translate_genres route: ${(error as Error).message}`
        );
        reply
          .status(500)
          .send({ success: false, error: 'Failed to translate genres' });
      }
    });

    // Development route to manually trigger shipping status updates (cron job)
    fastify.get('/dev_update_shipping_statuses', async (request: any, reply: any) => {
      try {
        logger.log('Manually triggering shipping status updates...');
        const summary = await shipping.updateAllShippingStatuses();
        reply.send({
          success: true,
          message: 'Shipping status update completed',
          summary,
        });
      } catch (error) {
        logger.log(
          `Error in /dev_update_shipping_statuses route: ${(error as Error).message}`
        );
        reply.status(500).send({
          success: false,
          error: (error as Error).message,
        });
      }
    });
  }

  // Public route to get average delivery times per country (past 2 weeks)
  fastify.get('/api/tracking/average-delivery-times', async (request: any, reply: any) => {
    try {
      const result = await shipping.getAverageDeliveryTimes();
      reply.send({ success: true, data: result });
    } catch (error) {
      logger.log(
        `Error in /api/tracking/average-delivery-times route: ${(error as Error).message}`
      );
      reply.status(500).send({
        success: false,
        error: (error as Error).message,
      });
    }
  });

  // Public route to get shipping information by country (delivery times + costs)
  fastify.get('/api/shipping/info-by-country', async (request: any, reply: any) => {
    try {
      const result = await shipping.getShippingInfoByCountry();
      reply.send({ success: true, data: result });
    } catch (error) {
      logger.log(
        `Error in /api/shipping/info-by-country route: ${(error as Error).message}`
      );
      reply.status(500).send({
        success: false,
        error: (error as Error).message,
      });
    }
  });

  // =============================================
  // Promotional playlist routes
  // =============================================

  // Get promotional setup data for a playlist
  fastify.get(
    '/promotional/:paymentId/:userHash/:playlistId',
    async (request: any, reply) => {
      const result = await promotional.getPromotionalSetup(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId
      );

      if (!result.success) {
        reply.status(result.error === 'Unauthorized' ? 401 : 400).send(result);
        return;
      }

      return result;
    }
  );

  // Save promotional setup data
  fastify.post(
    '/promotional/:paymentId/:userHash/:playlistId',
    async (request: any, reply) => {
      const {
        title,
        description,
        image,
        active,
        locale,
        shareDesign,
        keepDescription,
        descriptionLocale,
      } = request.body;

      if (!title) {
        reply.status(400).send({ success: false, error: 'Title is required' });
        return;
      }

      if (!description) {
        reply.status(400).send({ success: false, error: 'Description is required' });
        return;
      }

      const result = await promotional.savePromotionalSetup(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        {
          title,
          description: description || '',
          image,
          active: active !== false,
          locale: locale || 'en',
          shareDesign: shareDesign === true,
          keepDescription: keepDescription === true,
          descriptionLocale:
            typeof descriptionLocale === 'string' ? descriptionLocale : undefined,
        }
      );

      if (!result.success) {
        reply.status(result.error === 'Unauthorized' ? 401 : 400).send(result);
        return;
      }

      // The automatic review (src/promotionalReview.ts) runs in the
      // background; it only takes a submission still waiting and never
      // reviewed, so later saves of the same playlist do nothing.
      if (active !== false) {
        PromotionalReview.getInstance().queue(request.params.playlistId);
      }

      return result;
    }
  );

  // Check if promotional title/slug already exists
  fastify.post(
    '/promotional/:paymentId/:userHash/:playlistId/check-slug',
    async (request: any, reply) => {
      const { title } = request.body;

      if (!title) {
        reply.status(400).send({ success: false, error: 'Title is required' });
        return;
      }

      const result = await promotional.checkSlugAvailability(
        request.params.paymentId,
        request.params.userHash,
        request.params.playlistId,
        title
      );

      if (!result.success) {
        reply.status(result.error === 'Unauthorized' ? 401 : 400).send(result);
        return;
      }

      return result;
    }
  );

  // Client-side broken-chunk reporting. The browser posts here the moment a
  // lazy/dynamic import fails (almost always a stale index.html still pointing
  // at a previous deploy's chunk hashes), right before it attempts a
  // cache-busting reload. We throttle the Pushover alert via Redis so a deploy
  // that breaks chunks for many users at once yields a single notification per
  // window instead of a flood. Trusted IPs / development are filtered out by
  // PushoverClient itself, so only real production users trigger an alert.
  const BOT_UA_RE =
    /bot|crawler|spider|crawling|slurp|bingpreview|facebookexternalhit|whatsapp|telegrambot|headless|lighthouse|pagespeed|pingdom|gtmetrix|phantomjs|puppeteer|playwright|selenium|python-requests|python-urllib|curl\/|wget\/|axios\/|node-fetch|go-http-client|java\/|libwww|okhttp|scrapy/i;

  fastify.post('/chunk-error', async (request: any, reply: any) => {
    try {
      const body = request.body || {};
      const message = String(body.message || '').slice(0, 500);
      const pageUrl = String(body.url || '').slice(0, 500);
      const userAgent = String(
        body.userAgent || request.headers['user-agent'] || ''
      ).slice(0, 300);

      // Bots (crawlers, headless browsers, monitoring tools) routinely trip
      // chunk errors on stale cached pages; their reports are noise. Skip them
      // before the Redis counter so a bot can't consume the once-per-window
      // alert slot that a real user's report should trigger.
      if (BOT_UA_RE.test(userAgent)) {
        return reply.send({ success: true });
      }

      // Count reports within a 10-minute window; only alert on the first one.
      const windowMinutes = 10;
      const count = await cache.increment(
        'chunkError:alert',
        windowMinutes * 60
      );

      logger.log(
        color.yellow.bold(
          `Broken chunk reported (#${white.bold(
            String(count)
          )} in window) from ${white.bold(
            request.clientIp || 'unknown'
          )}: ${white.bold(message)}`
        )
      );

      if (count === 1) {
        const pushover = new PushoverClient();
        pushover.sendMessage(
          {
            title: 'QRSong: broken chunks detected',
            message:
              `A client failed to load a lazy chunk — likely a stale deploy.\n\n` +
              `Error: ${message}\n` +
              `Page: ${pageUrl}\n` +
              `IP: ${request.clientIp || 'unknown'}\n` +
              `UA: ${userAgent}\n\n` +
              `Further reports in the next ${windowMinutes} min are suppressed.`,
            sound: 'falling',
          },
          request.clientIp
        );
      }

      return reply.send({ success: true });
    } catch (error) {
      logger.log(`Error in /chunk-error: ${(error as Error).message}`);
      // Never surface an error to the client beacon; it is fire-and-forget.
      return reply.status(200).send({ success: true });
    }
  });

  // -- GET /fonts (public, no auth) --
  fastify.get('/fonts', async (request, reply) => {
    return sendCatalogue(request, reply, { success: true, data: FONTS });
  });

  // -- GET /google-fonts/lookup?family= (public, no auth) --
  // Resolves one Google family (an admin-chosen font outside the fixed list)
  // to its weights, so any card preview can load the right stylesheet.
  fastify.get('/google-fonts/lookup', async (request: any, reply) => {
    const family = String(request.query?.family ?? '').trim();
    if (!family) {
      return reply.status(400).send({ success: false, error: 'family is required' });
    }
    const match = await GoogleFonts.getInstance().findFamily(family);
    if (!match) {
      return reply.status(404).send({ success: false, error: 'Unknown Google font' });
    }
    return sendCatalogue(request, reply, {
      success: true,
      data: { ...match, css: familyToCss(match) },
    });
  });

  // -- GET /backgrounds (public, no auth) --
  fastify.get('/backgrounds', async (request, reply) => {
    return sendCatalogue(request, reply, { success: true, data: BACKGROUNDS });
  });

}
