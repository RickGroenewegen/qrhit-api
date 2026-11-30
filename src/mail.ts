import { SESClient, SendRawEmailCommand } from '@aws-sdk/client-ses';
import fs from 'fs/promises';
import Templates from './templates';
import { Payment } from '@prisma/client';
import { Playlist } from './interfaces/Playlist';
import Translation from './translation';
import PushoverClient from './pushover';
import Utils from './utils';
import axios from 'axios';
import { decode } from 'he';
import { CronJob } from 'cron';
import { color, white } from 'console-log-colors';
import Logger from './logger';
import cluster from 'cluster';
import { formatCostUsd, llm } from './llm';
import PrismaInstance from './prisma';
import BusinessContacts from './businessContacts';
import { CORRECTION_FORM_MARKER } from './config/constants';
import type {
  FinalCheckCorrectionTab,
  FinalCheckFlaggedImage,
} from './finalCheck';

const prisma = PrismaInstance.getInstance();

/** Gift boxes of an order: boxes per set (boxQuantity) × sets (amount), per line. */
function giftBoxCount(
  lines: { boxEnabled?: boolean | null; boxQuantity?: number | null; amount?: number | null }[]
): number {
  return lines.reduce(
    (sum, p) =>
      p.boxEnabled && (p.boxQuantity ?? 0) > 0
        ? sum + (p.boxQuantity ?? 0) * Math.max(1, Number(p.amount) || 1)
        : sum,
    0
  );
}

const PROMOTIONAL_CREDIT_AMOUNT = parseFloat(process.env['PROMOTIONAL_CREDIT_AMOUNT'] || '2.5');

interface MailParams {
  to: string | null;
  from: string;
  subject: string;
  html: string;
  text: string;
  attachments: Attachment[];
  unsubscribe: string;
  replyTo?: string;
}

interface Attachment {
  contentType: string;
  filename: string;
  data: string;
  isInline?: boolean;
  cid?: string;
}

/** A set in the gift mails (src/gift.ts). */
export interface GiftMailSet {
  name: string;
  numberOfTracks: number;
  type: 'digital' | 'physical' | 'sheets';
  gamesEnabled: boolean;
  appDesign: boolean;
  /** A copy gift: this many boxes of the set (src/gift.ts). Null: the whole set. */
  copies?: number | null;
}

/** "2 × " before a set line given as two or more copies; nothing otherwise. */
export function copiesPrefix(copies: number | null | undefined): string {
  return copies && copies > 1 ? `${copies} × ` : '';
}

/** An order line in the help mail after an abandoned payment (src/abandonedPayments.ts). */
export interface PaymentHelpMailLine {
  name: string;
  numberOfTracks: number;
  type: 'digital' | 'physical' | 'sheets';
  // sets of this playlist in the order
  amount: number;
  // the photo of the cards, else one card's front and back side by side,
  // else the playlist cover; none when none could be had
  picture: { data: Buffer; contentType: 'image/jpeg' | 'image/png'; card: boolean } | null;
}

class Mail {
  private static instance: Mail;
  private ses: SESClient | null = null;
  private templates: Templates = new Templates();
  private translation: Translation = new Translation();
  private pushover = new PushoverClient();
  private utils = new Utils();
  private logger = new Logger();

  private constructor() {
    this.initializeSES();
    this.initializeCron();
  }

  /**
   * Format promotional discount amount as Euro string
   */
  private getFormattedPromotionalAmount(): string {
    return `€${PROMOTIONAL_CREDIT_AMOUNT.toFixed(2).replace('.', ',')}`;
  }

  /**
   * Replace {{amount}} placeholder in translations with the promotional amount
   */
  private replaceAmountPlaceholder(translations: Record<string, string> | null): Record<string, string> | null {
    if (!translations) return null;
    const amount = this.getFormattedPromotionalAmount();
    const result: Record<string, string> = {};
    for (const key in translations) {
      result[key] = translations[key].replace(/\{\{amount\}\}/g, amount);
    }
    return result;
  }

  /**
   * Send the customer a "please update your design" email after finalCheck
   * flagged a user-actionable issue (profanity / Hitster references).
   *
   * The link points at the existing user-suggestions screen which already
   * lets the user re-open the designer for that playlist.
   */
  public async sendDesignAlterMail(
    email: string,
    fullname: string,
    locale: string,
    paymentId: string,
    userHash: string,
    playlistId: string,
    reason: 'inappropriate' | 'hitster',
    flaggedImages?: FinalCheckFlaggedImage[],
    correctionTab?: FinalCheckCorrectionTab,
    // The alternating designs (1-based) the problem is on; empty for a
    // single-design deck
    designs: number[] = []
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const translations = await this.translation.getTranslationsByPrefix(
      locale,
      'design_alter'
    );

    // The trailing route segment is the `:digital` flag on the correction page.
    // finalCheck (and therefore this email) only ever runs on PHYSICAL orders,
    // so pass 0. Passing 1 makes the page treat the order as digital, which
    // hides the physical-only card/box design editors needed to fix the flagged
    // images and greys out the "process corrections" action until track text is
    // changed.
    // `?tab=` opens the correction page straight on the editor that needs
    // fixing (card design, box design, or the track list).
    const tabQuery = correctionTab ? `?tab=${correctionTab}` : '';
    const designerLink = `${process.env['FRONTEND_URI']}/${locale}/usersuggestions/${paymentId}/${userHash}/${playlistId}/0${tabQuery}`;

    const reasonText =
      reason === 'hitster'
        ? translations?.['reasonHitster'] ||
          'Our automatic review found references to a third-party brand on your card.'
        : translations?.['reasonInappropriate'] ||
          'Our automatic review flagged content on your card that we cannot print.';

    // Human-readable fallback labels for each flagged page (used when a
    // translation is missing for the locale).
    const imageLabelFallback: Record<FinalCheckFlaggedImage['key'], string> = {
      cardFront: 'Card front',
      cardBack: 'Card back',
      boxFront: 'Box inlay (front)',
      boxBack: 'Box inlay (back)',
    };

    // Build the template view-model + matching inline cids for each flagged
    // image (cid 'flag0', 'flag1', …).
    // "{{ image }}" style placeholders in a design_alter translation
    const fill = (text: string, values: Record<string, string>) =>
      text.replace(/{{\s*(\w+)\s*}}/g, (match, name) => values[name] ?? match);

    const flaggedImageData = (flaggedImages || []).map((img, index) => {
      const labelKey = `image${img.key.charAt(0).toUpperCase()}${img.key.slice(
        1
      )}`;
      const image =
        translations?.[labelKey] || imageLabelFallback[img.key] || img.key;
      return {
        // With alternating designs, name the design the image belongs to
        name: img.design
          ? fill(translations?.['imageDesign'] || '{{ image }}, design {{ number }}', {
              image,
              number: String(img.design),
            })
          : image,
        cid: `flag${index}`,
      };
    });

    const designsAffected = designs.length
      ? fill(
          translations?.['designsAffected'] ||
            'Your cards take turns between several designs. This is about design {{ designs }}.',
          { designs: designs.join(', ') }
        )
      : '';

    const mailParams = {
      fullname: fullname || email.split('@')[0],
      designerLink,
      reasonText,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
      designsAffected,
      flaggedImages: flaggedImageData,
      flaggedImagesIntro:
        flaggedImageData.length > 0
          ? translations?.['flaggedImagesIntro'] ||
            'The image(s) below triggered this. Please remove or replace them before resubmitting:'
          : '',
    };

    try {
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/design_alter_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/design_alter_text',
        mailParams
      );

      const subject = this.translation.translate(
        'design_alter.subject',
        locale
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      // Attach each flagged rendered page inline so the customer sees exactly
      // which image triggered the review.
      (flaggedImages || []).forEach((img, index) => {
        attachments.push({
          contentType: 'image/png',
          filename: img.filename,
          data: this.wrapBase64(img.buffer.toString('base64')),
          isInline: true,
          cid: `flag${index}`,
        });
      });

      const rawEmail = await this.renderRaw(
        {
          // Customers must be able to reply to this mail (it asks them to
          // fix their design), so send it from the info address instead of
          // the noreply transactional sender.
          from: `${process.env['PRODUCT_NAME']} <${process.env['INFO_EMAIL']}>`,
          to: email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['INFO_EMAIL'],
        },
        false
      );

      const emailBuffer = Buffer.from(rawEmail);

      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.blue.bold(
          `Design-alter email sent to ${white.bold(email)} (reason: ${reason})`
        )
      );
    } catch (error) {
      console.error('Error while sending design-alter email:', error);
      this.logger.log(
        color.red.bold(
          `Failed to send design-alter email to ${white.bold(
            email
          )}: ${error}`
        )
      );
    }
  }

  /**
   * Tell the customer their review period ended while corrections they typed
   * were never approved. The printer pass holds such an order instead of
   * submitting the corrections for them, so without this mail it waits in
   * silence. One button per playlist that still has open corrections.
   */
  public async sendOpenCorrectionsMail(
    payment: {
      email: string;
      fullname: string | null;
      locale: string | null;
      orderId: string;
    },
    playlists: Array<{ name: string; link: string }>
  ): Promise<void> {
    if (!this.ses || playlists.length === 0) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;
    const locale = payment.locale || 'en';

    const mailParams = {
      fullname: payment.fullname || payment.email.split('@')[0],
      playlists,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations: await this.translation.getTranslationsByPrefix(
        locale,
        'open_corrections'
      ),
    };

    try {
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/open_corrections_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/open_corrections_text',
        mailParams
      );

      const subject = decode(
        this.translation.translate('open_corrections.subject', locale, {
          orderId: payment.orderId,
        })
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw(
        {
          // Sent from the info address so the customer can simply reply
          from: `${process.env['PRODUCT_NAME']} <${process.env['INFO_EMAIL']}>`,
          to: payment.email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['INFO_EMAIL'],
        },
        false
      );

      await this.ses.send(
        new SendRawEmailCommand({
          RawMessage: {
            Data: Buffer.from(rawEmail),
          },
        })
      );
      this.logger.log(
        color.blue.bold(
          `Open-corrections email sent to ${white.bold(
            payment.email
          )} for order ${white.bold(payment.orderId)}`
        )
      );
    } catch (error) {
      console.error('Error while sending open-corrections email:', error);
      this.logger.log(
        color.red.bold(
          `Failed to send open-corrections email to ${white.bold(
            payment.email
          )}: ${error}`
        )
      );
    }
  }

  /**
   * To the recipient of a gift (src/gift.ts), right after they redeemed it:
   * what is in their account now. Nothing about the order or its price.
   */
  public async sendGiftReceivedMail(
    to: { email: string; name: string; locale: string },
    gift: { fromName: string; sets: GiftMailSet[] }
  ): Promise<void> {
    const frontend = process.env['FRONTEND_URI'];
    await this.sendGiftMail('gift_received', to, {
      fromName: gift.fromName,
      sets: gift.sets,
      hasGames: gift.sets.some((set) => set.gamesEnabled),
      hasAppDesign: gift.sets.some((set) => set.appDesign),
      accountLink: `${frontend}/${to.locale}/my-account`,
      appLink: `${frontend}/${to.locale}/download-app`,
    }, { from: gift.fromName });
  }

  /** To the giver, once their gift was redeemed. Their invoice stays theirs. */
  public async sendGiftRedeemedMail(
    to: { email: string; name: string; locale: string },
    gift: { recipientName: string; sets: GiftMailSet[] }
  ): Promise<void> {
    await this.sendGiftMail('gift_redeemed', to, {
      recipientName: gift.recipientName,
      sets: gift.sets,
      accountLink: `${process.env['FRONTEND_URI']}/${to.locale}/my-account`,
    }, { name: gift.recipientName });
  }

  private async sendGiftMail(
    template: 'gift_received' | 'gift_redeemed',
    to: { email: string; name: string; locale: string },
    params: Record<string, unknown>,
    subjectParams: Record<string, string>
  ): Promise<void> {
    if (!this.ses || !to.email) return;
    const locale = to.locale || 'en';
    const translations = await this.translation.getTranslationsByPrefix(locale, template);
    const mailParams = {
      ...params,
      fullname: to.name || to.email.split('@')[0],
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
      intro: this.translation.translate(`${template}.intro`, locale, subjectParams),
      setLines: (params['sets'] as GiftMailSet[]).map(
        (set) =>
          copiesPrefix(set.copies) +
          this.translation.translate(`${template}.set`, locale, {
            count: set.numberOfTracks,
            playlist: set.name,
          })
      ),
    };
    try {
      const logoBuffer = await fs.readFile(`${process.env['ASSETS_DIR']}/images/mail/logo.png`);
      const html = await this.templates.render(`mails/${template}_html`, mailParams);
      const text = await this.templates.render(`mails/${template}_text`, mailParams);
      const subject = decode(this.translation.translate(`${template}.subject`, locale, subjectParams));
      const rawEmail = await this.renderRaw(
        {
          from: `${process.env['PRODUCT_NAME']} <${process.env['INFO_EMAIL']}>`,
          to: to.email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments: [
            {
              contentType: 'image/png',
              filename: 'logo.png',
              data: this.wrapBase64(logoBuffer.toString('base64')),
              isInline: true,
              cid: 'logo',
            },
          ],
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['INFO_EMAIL'],
        },
        false
      );
      await this.ses.send(new SendRawEmailCommand({ RawMessage: { Data: Buffer.from(rawEmail) } }));
      this.logger.log(color.blue.bold(`${template} mail sent to ${white.bold(to.email)}`));
    } catch (error) {
      this.logger.log(
        color.red.bold(`Failed to send ${template} mail to ${white.bold(to.email)}: ${error}`)
      );
    }
  }

  /**
   * To a customer whose payment was canceled, failed or expired and who did
   * not pay otherwise (src/abandonedPayments.ts): their cards, a link that
   * pays this same order again, and above all an invitation to reply. Sent
   * from and replied to the info address, so a reply reaches us. `sendTo`
   * replaces the recipient (an example or a test). True once SES took it.
   */
  public async sendPaymentHelpMail(
    to: { email: string; name: string; locale: string },
    order: { orderId: string; lines: PaymentHelpMailLine[]; resumeUrl: string; validUntil: Date },
    sendTo?: string
  ): Promise<boolean> {
    if (!this.ses || !to.email) return false;
    const locale = to.locale || 'en';
    const translations = await this.translation.getTranslationsByPrefix(locale, 'payment_help');
    const lineLabel = {
      physical: 'printed',
      sheets: 'sheets',
      digital: 'digital',
    } as const;
    // translate() fills params through Mustache, which HTML-escapes them
    // already: the HTML template prints these with {{{ }}}, the text one gets
    // them decoded
    const t = (key: string, params: Record<string, unknown>) => {
      const html = this.translation.translate(`payment_help.${key}`, locale, params);
      return { html, text: decode(html) };
    };
    const lines = order.lines.map((line, index) => ({
      name: line.name,
      cid: line.picture ? `card${index}` : null,
      card: line.picture?.card === true,
      detail: t(lineLabel[line.type], { count: line.numberOfTracks }),
      sets: line.amount > 1 ? t('sets', { amount: line.amount }) : null,
    }));
    const mailParams = {
      // may be empty: the greeting is then just "Hello,"
      fullname: to.name,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
      lines,
      resumeUrl: order.resumeUrl,
      intro: t('intro', { orderId: order.orderId }),
      validUntil: t('validUntil', {
        date: new Intl.DateTimeFormat(locale, {
          day: 'numeric',
          month: 'long',
          timeZone: 'Europe/Amsterdam',
        }).format(order.validUntil),
      }),
    };
    try {
      const logoBuffer = await fs.readFile(`${process.env['ASSETS_DIR']}/images/mail/logo.png`);
      const html = await this.templates.render('mails/payment_help_html', mailParams);
      const text = await this.templates.render('mails/payment_help_text', mailParams);
      const subject = decode(this.translation.translate('payment_help.subject', locale));
      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: this.wrapBase64(logoBuffer.toString('base64')),
          isInline: true,
          cid: 'logo',
        },
      ];
      order.lines.forEach((line, index) => {
        if (!line.picture) return;
        attachments.push({
          contentType: line.picture.contentType,
          filename: `card${index + 1}.${line.picture.contentType === 'image/jpeg' ? 'jpg' : 'png'}`,
          data: this.wrapBase64(line.picture.data.toString('base64')),
          isInline: true,
          cid: `card${index}`,
        });
      });
      const rawEmail = await this.renderRaw({
        // Replies must reach us: the mail asks them to answer it
        from: `${process.env['PRODUCT_NAME']} <${process.env['INFO_EMAIL']}>`,
        to: sendTo || to.email,
        subject: this.encodeHeader(subject),
        html,
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['INFO_EMAIL'],
      });
      await this.ses.send(new SendRawEmailCommand({ RawMessage: { Data: Buffer.from(rawEmail) } }));
      this.logger.log(
        color.blue.bold(
          `Payment help mail for order ${white.bold(order.orderId)} sent to ${white.bold(sendTo || to.email)}`
        )
      );
      return true;
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Failed to send the payment help mail for order ${white.bold(order.orderId)}: ${error}`
        )
      );
      return false;
    }
  }

  /**
   * Send a customer registration pincode email for account creation.
   * @param email The user's email address
   * @param fullname The user's full name
   * @param pincode The 6-digit verification pincode
   * @param locale The user's locale (default: 'en')
   */
  public async sendCustomerRegistrationPincode(
    email: string,
    fullname: string,
    pincode: string,
    locale: string = 'en'
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    // Fetch translations for customer pincode mail
    const translations = await this.translation.getTranslationsByPrefix(
      locale,
      'customer_pincode'
    );

    const mailParams = {
      fullname: fullname || email.split('@')[0],
      pincode,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/customer_pincode_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/customer_pincode_text',
        mailParams
      );

      const subject = this.translation.translate(
        'customer_pincode.subject',
        locale
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw(
        {
          from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
          to: email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['REPLY_TO_EMAIL'],
        },
        false // No BCC for pincode emails
      );

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.blue.bold(
          `Customer registration pincode email sent to ${white.bold(email)}`
        )
      );
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Failed to send customer registration pincode email to ${white.bold(
            email
          )}: ${error}`
        )
      );
    }
  }

  /**
   * Send a forgot password pincode email for password reset.
   * @param email The user's email address
   * @param fullname The user's full name
   * @param pincode The 6-digit verification pincode
   * @param locale The user's locale (default: 'en')
   */
  public async sendForgotPasswordPincode(
    email: string,
    fullname: string,
    pincode: string,
    locale: string = 'en'
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    // Fetch translations for forgot password pincode mail
    const translations = await this.translation.getTranslationsByPrefix(
      locale,
      'forgot_password_pincode'
    );

    const mailParams = {
      fullname: fullname || email.split('@')[0],
      pincode,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/forgot_password_pincode_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/forgot_password_pincode_text',
        mailParams
      );

      const subject = this.translation.translate(
        'forgot_password_pincode.subject',
        locale
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw(
        {
          from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
          to: email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['REPLY_TO_EMAIL'],
        },
        false // No BCC for pincode emails
      );

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.blue.bold(
          `Forgot password pincode email sent to ${white.bold(email)}`
        )
      );
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Failed to send forgot password pincode email to ${white.bold(
            email
          )}: ${error}`
        )
      );
    }
  }

  public static getInstance(): Mail {
    if (!Mail.instance) {
      Mail.instance = new Mail();
    }
    return Mail.instance;
  }

  private initializeSES(): void {
    this.ses = new SESClient({
      credentials: {
        accessKeyId: process.env['AWS_SES_ACCESS_KEY_ID']!,
        secretAccessKey: process.env['AWS_SES_SECRET_KEY_ID']!,
      },
      region: process.env['AWS_SES_REGION'],
    });
  }

  private async initializeCron(): Promise<void> {
    const isMainServer = await this.utils.isMainServer();
    if (
      (isMainServer || process.env['ENVIRONMENT'] === 'development') &&
      cluster.isPrimary
    ) {
      this.startCron();
    }
  }

  public startCron(): void {
    // Initialize cron job to run at 3 AM
    new CronJob(
      '0 3 * * *',
      () => {
        this.uploadContacts();
      },
      null,
      true
    );
    // Company contacts onto the NL/EN/DE business lists. Errors are logged
    // and pushed inside sync().
    new CronJob(
      '30 3 * * *',
      () => {
        BusinessContacts.getInstance()
          .sync()
          .catch(() => {});
      },
      null,
      true
    );
  }

  /**
   * Notify the business inbox about a new lead from the /business intake
   * form. Mirrors the business branch of the contact form: goes to
   * BUSINESS_CONTACT_EMAIL (falling back to INFO_EMAIL) with Reply-To set to
   * the lead, so answering from the inbox reaches them directly.
   */
  async sendBusinessLeadNotification(lead: {
    company: string;
    fullname: string;
    email: string;
    phone?: string | null;
    message?: string | null;
    locale?: string | null;
    /** Set for a quote request: what was asked and where to pick it up. */
    quote?: {
      requestId: number;
      quantity: number;
      website?: string | null;
      brandKitUrl?: string | null;
      files: string[];
      dashboardUrl: string;
    };
  }): Promise<void> {
    if (!this.ses) return;

    const toEmail =
      process.env['BUSINESS_CONTACT_EMAIL'] || process.env['INFO_EMAIL']!;

    const rows: Array<[string, string]> = [
      ['Company', lead.company],
      ['Contact', lead.fullname],
      ['E-mail', lead.email],
    ];
    if (lead.phone && String(lead.phone).trim()) {
      rows.push(['Phone', String(lead.phone).trim()]);
    }
    if (lead.locale) {
      rows.push(['Language', lead.locale]);
    }
    if (lead.quote) {
      rows.push(['Quote request', `#${lead.quote.requestId}: ${lead.quote.quantity} boxes, design + quotation within 24 hours`]);
      if (lead.quote.website) rows.push(['Website', lead.quote.website]);
      if (lead.quote.brandKitUrl) rows.push(['Brand kit link', lead.quote.brandKitUrl]);
      if (lead.quote.files.length) rows.push(['Brand kit files', lead.quote.files.join('\n')]);
      rows.push(['Dashboard', lead.quote.dashboardUrl]);
    }
    if (lead.message && String(lead.message).trim()) {
      rows.push(['Message', String(lead.message).trim()]);
    }

    const html = rows
      .map(
        ([label, value]) =>
          `<p><strong>${label}:</strong> ${this.escapeHtml(value).replace(/\r?\n/g, '<br>')}</p>`
      )
      .join('\n');
    const text = rows.map(([label, value]) => `${label}: ${value}`).join('\n');

    // Form values end up in raw MIME headers; keep them single-line.
    const headerSafe = (value: string) => value.replace(/[\r\n<>"]/g, ' ').replace(/\s+/g, ' ').trim();
    const senderName = headerSafe(lead.fullname) || process.env['PRODUCT_NAME']!;
    const subject = lead.quote
      ? `${process.env['PRODUCT_NAME']} Quote request (${lead.quote.quantity} boxes): ${headerSafe(lead.company)}`
      : `${process.env['PRODUCT_NAME']} Business request: ${headerSafe(lead.company)}`;

    this.logger.log(
      color.blue.bold(
        `Business lead from ${white.bold(lead.email)} (${white.bold(lead.company)}) mailed to ${white.bold(toEmail)}`
      )
    );

    const rawEmail = await this.renderRaw({
      from: `${senderName} <${process.env['FROM_EMAIL']}>`,
      to: toEmail,
      subject,
      html,
      text,
      attachments: [] as Attachment[],
      unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
      replyTo: lead.email,
    });

    await this.ses.send(
      new SendRawEmailCommand({
        RawMessage: { Data: Buffer.from(rawEmail) },
      })
    );
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async sendContactForm(
    data: any,
    ip: string
  ): Promise<{ success: boolean; error?: string }> {
    const { captchaToken, honeypot, ...otherData } = data;

    // Verify reCAPTCHA token
    const { isHuman, score } = await this.utils.verifyRecaptcha(captchaToken);

    if (!isHuman) {
      this.logger.log(
        color.yellow.bold(
          `reCAPTCHA failed for contact form from ${white.bold(otherData.email || 'unknown')} (IP: ${white.bold(ip)})`
        )
      );
      return { success: false, error: 'reCAPTCHA verification failed' };
    }

    // Check for spam using heuristics
    const spamCheck = this.utils.isSpam({
      name: otherData.name,
      email: otherData.email,
      message: otherData.message,
      honeypot: honeypot,
    });

    if (spamCheck.isSpam) {
      this.logger.log(
        color.yellow.bold(
          `Spam detected from ${white.bold(otherData.email)} (IP: ${white.bold(ip)}): ${white(spamCheck.reason || 'Unknown')}`
        )
      );
      return { success: false, error: 'Message detected as spam' };
    }

    // Log contact form submission with user's IP
    this.logger.log(
      color.blue.bold(
        `Contact form submitted by ${white.bold(otherData.email)} from IP ${white.bold(ip)} (score: ${white.bold(String(score))})`
      )
    );
    this.logger.log(
      color.blue.bold(
        `  Name: ${white(otherData.name)}, Subject: ${white(otherData.subject || 'N/A')}, Type: ${white(otherData.inquiryType || 'N/A')}`
      )
    );

    try {
      // Store in database (locale will be detected from message)
      const contactEmail = await prisma.contactEmail.create({
        data: {
          name: otherData.name,
          email: otherData.email,
          subject: otherData.subject || null,
          message: otherData.message,
          locale: null, // Will be detected by AI
          ip: ip,
        },
      });

      // Run translation, draft generation, email notification, and pushover in background (don't block response)
      this.processContactFormBackground(
        contactEmail.id,
        otherData,
        data.name,
        ip,
        otherData.inquiryType
      );

      return { success: true };
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Failed to process contact form from ${white.bold(otherData.email)} (IP: ${white.bold(ip)}): ${error}`
        )
      );
      return { success: false, error: 'Failed to process contact form' };
    }
  }

  /**
   * Process contact form background tasks (translation, email notification, pushover)
   * This runs asynchronously after the API response is sent
   */
  private async processContactFormBackground(
    emailId: number,
    otherData: any,
    senderName: string,
    ip: string,
    inquiryType?: string
  ): Promise<void> {
    // Translate message to Dutch
    this.translateContactEmailToDutch(emailId, otherData.message);

    // Send notification email to admin
    const message = `
    <p><strong>Type:</strong> ${inquiryType === 'business' ? 'Business' : 'Private'}</p>
    <p><strong>Name:</strong> ${otherData.name}</p>
    <p><strong>E-mail:</strong> ${otherData.email}</p>
    <p><strong>Message:</strong> ${otherData.message}</p>`;

    const toEmail = inquiryType === 'business' && process.env['BUSINESS_CONTACT_EMAIL']
      ? process.env['BUSINESS_CONTACT_EMAIL']
      : process.env['INFO_EMAIL']!;

    this.logger.log(
      color.blue.bold(
        `Contact form routing: inquiryType="${inquiryType}", BUSINESS_CONTACT_EMAIL="${process.env['BUSINESS_CONTACT_EMAIL'] || 'not set'}", sending to: ${white.bold(toEmail)}`
      )
    );

    const rawEmail = await this.renderRaw({
      from: `${senderName} <${process.env['FROM_EMAIL']}>`,
      to: toEmail,
      subject: `${process.env['PRODUCT_NAME']} Contact form${inquiryType === 'business' ? ' (Business)' : ''}`,
      html: message,
      text: message,
      attachments: [] as Attachment[],
      unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
      replyTo: otherData.email,
    });

    const emailBuffer = Buffer.from(rawEmail);

    const command = new SendRawEmailCommand({
      RawMessage: {
        Data: emailBuffer,
      },
    });

    if (this.ses) {
      await this.ses.send(command);
      this.pushover.sendMessage(
        {
          title: `QRSong! Contactformulier`,
          message: `Nieuw bericht: van ${otherData.email}`,
          sound: 'incoming',
        },
        ip
      );
    }
  }

  /**
   * Detect language and translate contact email message to Dutch (structured output)
   */
  private async translateContactEmailToDutch(emailId: number, message: string): Promise<void> {
    try {
      const { data: result, costUsd } = await llm.tryJsonWithCost<{
        detectedLocale: string;
        dutchTranslation: string;
      }>('contactTranslate', {
        temperature: 0.3,
        messages: [
          {
            role: 'system',
            content: 'Detect the language of the text and translate it to Dutch. Return both the detected language code and the Dutch translation.',
          },
          { role: 'user', content: message },
        ],
        schema: {
          name: 'processTranslation',
          description: 'Process the detected language and Dutch translation of the message',
          schema: {
            type: 'object',
            properties: {
              detectedLocale: {
                type: 'string',
                description: 'ISO 639-1 language code of the detected language (e.g., en, nl, de, fr, es, it, pt, pl, sv, ru, cn, jp, hin)',
              },
              dutchTranslation: {
                type: 'string',
                description: 'The message translated to Dutch. If the original is already in Dutch, return the original text.',
              },
            },
            required: ['detectedLocale', 'dutchTranslation'],
          },
        },
      });

      if (result) {
        const { detectedLocale, dutchTranslation } = result;

        await prisma.contactEmail.update({
          where: { id: emailId },
          data: {
            locale: detectedLocale,
            translatedMessage: dutchTranslation,
          },
        });
        this.logger.log(color.green(`[ContactEmail] Detected locale: ${detectedLocale}, translated message ${emailId} to Dutch (${formatCostUsd(costUsd)})`));
      }
    } catch (error) {
      this.logger.log(color.red(`[ContactEmail] Translation error: ${error}`));
    }
  }

  async sendEmail(
    orderType: string,
    payment: any,
    playlists: Playlist[] | [],
    filename: string = '',
    filenameDigital: string = '',
    invoicePath: string = '',
    bingoDownloadUrl?: string
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    let numberOfTracks = 0;

    // Calculate the total number of tracks
    for (const playlist of playlists) {
      numberOfTracks += playlist.numberOfTracks;
    }

    // A line is `amount` sets of its cards, each set with `boxQuantity` boxes.
    // The physical confirmation counts every set: one line of 45 sets reads
    // "45 × 139" cards and 45 boxes, several lines the cards of all their
    // sets. Order 100009603 (45 sets) said "139 cards" and "1x" gift box.
    const setsOf = (p: any) => Math.max(1, Number(p.amount) || 1);
    const cardCount =
      playlists.length === 1 && setsOf(playlists[0]) > 1
        ? `${setsOf(playlists[0])} × ${playlists[0].numberOfTracks}`
        : String(
            playlists.reduce(
              (sum: number, p: any) => sum + p.numberOfTracks * setsOf(p),
              0
            )
          );
    const boxQuantity = giftBoxCount(playlists as any[]);

    // A set given away (src/gift.ts) is mailed to whoever holds it now, in
    // their name and language, with their own links and without anything of
    // the order (number, address) that would tell them what it cost
    if (orderType === 'digital' && playlists.length > 0) {
      const holder = await this.giftedLineHolder(payment, playlists[0]);
      if (holder) {
        payment = {
          ...payment,
          email: holder.email,
          fullname: holder.displayName,
          locale: holder.locale || payment.locale,
          userId: holder.id,
          orderId: '',
          address: null,
          housenumber: null,
          city: null,
          zipcode: null,
          countrycode: null,
          invoiceAddress: null,
          differentInvoiceAddress: false,
          user: { ...(payment.user || {}), hash: holder.hash },
          giftedSet: true,
        };
        if (bingoDownloadUrl) {
          bingoDownloadUrl = `${process.env['FRONTEND_URI']}/${payment.locale}/my-account`;
        }
      }
    }

    const translations = this.replaceAmountPlaceholder(
      await this.translation.getTranslationsByPrefix(payment.locale, 'mail')
    );

    const sendPhysicalLink =
      filename &&
      filename.length > 0 &&
      orderType == 'digital' &&
      this.utils.isTrustedEmail(payment.email!);

    const mailParams = {
      payment,
      playlists,
      giftedSet: !!payment.giftedSet,
      orderId: payment.orderId,
      fullname: payment.fullname,
      email: payment.email,
      address: payment.address,
      housenumber: payment.housenumber,
      city: payment.city,
      zipcode: payment.zipcode,
      country: payment.countrycode,
      invoiceAddress: payment.invoiceAddress,
      invoiceHousenumber: payment.invoiceHousenumber,
      invoiceCity: payment.invoiceCity,
      invoiceZipcode: payment.invoiceZipcode,
      invoiceCountry: payment.invoiceCountrycode,
      differentInvoiceAddress: payment.differentInvoiceAddress,
      digitalDownloadCorrectionLink: `${process.env['FRONTEND_URI']}/${payment.locale}/usersuggestions/${payment.paymentId}/${payment.user.hash}/${playlists[0].playlistId}/1`,
      digitalDownloadLink: `${process.env['API_URI']}/download/${payment.paymentId}/${payment.user.hash}/${playlists[0].playlistId}/digital`,
      downloadLink: `${process.env['API_URI']}/download/${payment.paymentId}/${payment.user.hash}/${playlists[0].playlistId}/printer`,
      promotionalSetupLink: `${process.env['FRONTEND_URI']}/${payment.locale}/promotional/${payment.paymentId}/${payment.user.hash}/${playlists[0].playlistId}`,
      sendPhysicalLink,
      // The promotional reward goes to the order's buyer, not a gift's holder
      showPromotionalCta: !playlists[0]?.featured && !payment.giftedSet,
      // "Bought these for someone else?": a set can be given from My account
      showGiftHint: orderType === 'digital' && !payment.giftedSet,
      numberOfTracks,
      productName: process.env['PRODUCT_NAME'],
      translations,
      countries: await this.translation.getTranslationsByPrefix(
        payment.locale,
        'countries'
      ),
      bingoDownloadUrl,
      hasBingo: !!bingoDownloadUrl,
      cardCount,
      hasBox: boxQuantity > 0,
      boxQuantity,
      // Gift cards are the voucher_* templates.
      ...(await this.appDesignMailParams(payment, !orderType.startsWith('voucher'))),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      let locale = payment.locale;

      let templateName = orderType;

      const html = await this.templates.render(
        `mails/${templateName}_html`,
        mailParams
      );
      const text = await this.templates.render(
        `mails/${templateName}_text`,
        mailParams
      );

      let subject = '';

      if (orderType === 'digital') {
        subject = this.translation.translate(
          'mail.mailSubjectDigital',
          locale,
          {
            orderId: payment.orderId,
            playlist: playlists[0].name,
          }
        );
      } else if (orderType === 'voucher_digital') {
        subject = this.translation.translate('mail.mailSubjectVoucher', locale);
      } else if (orderType === 'voucher_physical') {
        subject = this.translation.translate(
          'mail.mailSubjectVoucherPhysical',
          locale
        );
      } else if (playlists.length == 1) {
        subject = this.translation.translate('mail.mailSubject', locale, {
          orderId: payment.orderId,
          playlist: playlists[0].name,
        });
      } else {
        subject = this.translation.translate('mail.mailSubject', locale, {
          orderId: payment.orderId,
        });
      }

      subject = decode(subject);

      let attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      if (orderType === 'voucher_physical' || orderType === 'voucher_digital') {
        const filePath = `${process.env['PUBLIC_DIR']}/pdf/${filenameDigital}`;
        const fileBuffer = await fs.readFile(filePath);
        const fileBase64 = this.wrapBase64(fileBuffer.toString('base64'));
        attachments.push({
          contentType: 'application/pdf',
          filename: 'voucher.pdf',
          data: fileBase64,
        });
      }

      if (
        orderType === 'voucher_physical' &&
        filename &&
        filename.length > 0 &&
        this.utils.isTrustedEmail(payment.email!)
      ) {
        const filePath = `${process.env['PUBLIC_DIR']}/pdf/${filename}`;
        const fileBuffer = await fs.readFile(filePath);
        const fileBase64 = this.wrapBase64(fileBuffer.toString('base64'));
        attachments.push({
          contentType: 'application/pdf',
          filename: 'voucher_printer.pdf',
          data: fileBase64,
        });
      }

      // Attach invoice PDF if provided
      if (invoicePath.length > 0) {
        const fileBuffer = await fs.readFile(invoicePath);
        const fileBase64 = this.wrapBase64(fileBuffer.toString('base64'));
        attachments.push({
          contentType: 'application/pdf',
          filename: 'invoice.pdf',
          data: fileBase64,
        });
      }

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: payment.email,
        subject,
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
      });

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
    } catch (error) {
      console.error('Error while sending email with attachment', error);
    }
  }

  async sendTrackingEmail(
    payment: Payment,
    trackingLink: string,
    invoicePath: string
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const mailParams = {
      payment,
      trackingLink,
      productName: process.env['PRODUCT_NAME'],
      translations: await this.translation.getTranslationsByPrefix(
        payment.locale,
        'mail'
      ),
      // Tracking mails only go out for printed card orders.
      ...(await this.appDesignMailParams(payment, true)),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      let locale = payment.locale;

      const html = await this.templates.render(
        `mails/tracking_html`,
        mailParams
      );
      const text = await this.templates.render(
        `mails/tracking_text`,
        mailParams
      );

      const subject = this.translation.translate(
        'mail.trackingMailSubject',
        locale,
        {
          orderId: payment.orderId,
        }
      );

      let attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      if (invoicePath.length > 0) {
        // Read the PDF file and convert it to Base64
        const fileBuffer = await fs.readFile(invoicePath);
        const fileBase64 = this.wrapBase64(fileBuffer.toString('base64'));

        attachments.push({
          contentType: 'application/pdf',
          filename: 'invoice.pdf',
          data: fileBase64,
        });
      }

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: payment.email,
        subject,
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['REPLY_TO_EMAIL'],
      });

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
    } catch (error) {
      console.error('Error while sending email with attachment', error);
    }
  }

  async sendBoxInstructionsEmail(payment: Payment): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const giftBoxLink = `${process.env['FRONTEND_URI']}/${payment.locale}/gift-box`;
    const foldGuideLink = `${giftBoxLink}/how-to-fold`;
    // four steps of the folding animation with a play button, written by the site's
    // _scripts/encode-fold-steps.mjs under a name that never changes
    const foldGuideImage = `${process.env['FRONTEND_URI']}/assets/images/gift-box-fold-guide.jpg`;

    const translations = await this.translation.getTranslationsByPrefix(
      payment.locale,
      'mail'
    );

    // Say how many boxes come flat (boxes per set × sets, every line): an
    // order of 45 sets gets 45 boxes to fold. When the lines cannot be read
    // the intro stays the general "one or more gift boxes".
    let boxes = 0;
    try {
      boxes = giftBoxCount(
        await prisma.paymentHasPlaylist.findMany({
          where: { paymentId: payment.id },
          select: { boxEnabled: true, boxQuantity: true, amount: true },
        })
      );
    } catch {
      // keep the general intro
    }
    if (translations && boxes > 0) {
      translations.boxInstructionsIntro =
        boxes === 1
          ? this.translation.translate('mail.boxInstructionsIntroOne', payment.locale)
          : this.translation.translate('mail.boxInstructionsIntroMany', payment.locale, {
              count: boxes,
            });
    }

    const mailParams = {
      payment,
      foldGuideLink,
      foldGuideImage,
      giftBoxLink,
      productName: process.env['PRODUCT_NAME'],
      translations,
      currentYear: new Date().getFullYear(),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/box_instructions_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/box_instructions_text',
        mailParams
      );

      const subject = this.translation.translate(
        'mail.boxInstructionsMailSubject',
        payment.locale,
        {
          orderId: payment.orderId,
        }
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: payment.email,
        subject,
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['REPLY_TO_EMAIL'],
      });

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
    } catch (error) {
      console.error('Error while sending box instructions email:', error);
    }
  }

  async sendFinalizedMail(
    payment: Payment & { user: { hash: string } },
    reviewLink: string,
    playlist: any
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const mailParams = {
      payment,
      playlist,
      reviewLink,
      promotionalSetupLink: `${process.env['FRONTEND_URI']}/${payment.locale}/promotional/${payment.paymentId}/${payment.user.hash}/${playlist.playlistId}`,
      showPromotionalCta: !playlist?.featured,
      productName: process.env['PRODUCT_NAME'],
      translations: this.replaceAmountPlaceholder(
        await this.translation.getTranslationsByPrefix(payment.locale, 'mail')
      ),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      let locale = payment.locale;

      const html = await this.templates.render(
        `mails/finalized_html`,
        mailParams
      );
      const text = await this.templates.render(
        `mails/finalized_text`,
        mailParams
      );

      const subject = decode(
        this.translation.translate('mail.finalizedMailSubject', locale, {
          orderId: payment.orderId,
          playlist: playlist.name,
        })
      );

      let attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: payment.email,
        subject,
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['REPLY_TO_EMAIL'],
      });

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
    } catch (error) {
      console.error('Error while sending finalized email', error);
      this.pushover.sendMessage(
        {
          title: 'Finalized mail failed',
          message: `Failed to send finalized mail for order ${payment.orderId} (${payment.email}): ${error instanceof Error ? error.message : 'Unknown error'}`,
          sound: 'falling',
        },
        ''
      );
    }
  }

  async sendToPrinterMail(
    payment: Payment & { user: { hash: string } },
    playlist: any,
    bingoDownloadUrl?: string
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const translations = await this.translation.getTranslationsByPrefix(
      payment.locale,
      'mail'
    );

    // Interpolate playlist name into printingStarted translation
    const printingStartedText = this.translation.translate(
      'mail.printingStarted',
      payment.locale,
      { playlist: playlist.name || 'your playlist' }
    );
    if (translations) {
      translations.printingStarted = printingStartedText;
    }

    const mailParams = {
      payment,
      playlist,
      orderId: payment.orderId,
      numberOfTracks: playlist.tracks?.length || 0,
      digitalDownloadLink: `${process.env['API_URI']}/download/${payment.paymentId}/${payment.user.hash}/${playlist.playlistId}/digital`,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
      bingoDownloadUrl,
      hasBingo: !!bingoDownloadUrl,
      hasBox: !!playlist.boxEnabled && (playlist.boxQuantity || 0) > 0,
      // boxQuantity is per set: the line's total is that times its sets
      boxQuantity: giftBoxCount([playlist]),
      // From now on the set can be given as a gift (src/gift.ts)
      showGiftHint: playlist.type !== 'giftcard',
      ...(await this.appDesignMailParams(payment, true)),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      let locale = payment.locale;

      const html = await this.templates.render(
        `mails/send_to_printer_html`,
        mailParams
      );
      const text = await this.templates.render(
        `mails/send_to_printer_text`,
        mailParams
      );

      const subject = decode(
        this.translation.translate('mail.sendToPrinterMailSubject', locale, {
          orderId: payment.orderId,
          playlist: playlist.name,
        })
      );

      let attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: payment.email,
        subject,
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['REPLY_TO_EMAIL'],
      });

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
    } catch (error) {
      console.error('Error while sending email with attachment', error);
    }
  }

  /**
   * The holder of a mailed order line when it has been given away
   * (payment_has_playlist.ownerUserId), else null: the buyer gets the mail.
   * `playlist` is a line from getPlaylistsByPaymentId (paymentHasPlaylistId)
   * or a bare playlist (its database id).
   */
  private async giftedLineHolder(
    payment: { id?: number },
    playlist: any
  ): Promise<{ id: number; email: string; displayName: string; locale: string | null; hash: string } | null> {
    try {
      const where = playlist?.paymentHasPlaylistId
        ? { id: Number(playlist.paymentHasPlaylistId) }
        : payment?.id && playlist?.id
          ? { paymentId: payment.id, playlistId: Number(playlist.id), type: 'digital' }
          : null;
      if (!where) return null;
      const line = await prisma.paymentHasPlaylist.findFirst({
        where,
        select: {
          ownerUserId: true,
          owner: { select: { id: true, email: true, displayName: true, locale: true, hash: true } },
        },
      });
      return line?.ownerUserId && line.owner ? line.owner : null;
    } catch {
      return null;
    }
  }

  /**
   * What the order mails say about App Designer: an invitation when the
   * account does not own it yet, a pointer to the designer when it does.
   * Nothing for gift cards or orders without an account.
   */
  private async appDesignMailParams(
    payment: { userId?: number | null; locale?: string | null },
    isCards: boolean
  ): Promise<{ showAppDesign: boolean; appDesignEntitled: boolean; appDesignUrl: string }> {
    const locale = payment.locale || 'en';
    if (!isCards || !payment.userId) {
      return { showAppDesign: false, appDesignEntitled: false, appDesignUrl: '' };
    }
    let entitled = false;
    try {
      entitled = (await prisma.appDesignPurchase.count({ where: { userId: payment.userId } })) > 0;
    } catch {
      // An unknown answer only changes the wording; the mail still goes out.
    }
    return {
      showAppDesign: true,
      appDesignEntitled: entitled,
      appDesignUrl: entitled
        ? `${process.env['FRONTEND_URI']}/${locale}/my-account/app-design`
        : `${process.env['FRONTEND_URI']}/${locale}/app-designer`,
    };
  }

  /**
   * App Designer bought: how it works and where to design. The invoice goes
   * out in its own mail (sendUpgradeInvoiceEmail).
   */
  async sendAppDesignEnabledEmail(purchaseId: number): Promise<void> {
    if (!this.ses) return;

    const purchase = await prisma.appDesignPurchase.findUnique({
      where: { id: purchaseId },
      include: { user: { select: { email: true, locale: true, displayName: true } } },
    });
    if (!purchase?.user?.email) return;

    const lastOrder = await prisma.payment.findFirst({
      where: { userId: purchase.userId, status: 'paid' },
      orderBy: { createdAt: 'desc' },
      select: { fullname: true, locale: true },
    });
    const locale = purchase.user.locale || lastOrder?.locale || 'en';

    const translations = await this.translation.getTranslationsByPrefix(locale, 'mail');
    const mailParams = {
      productName: process.env['PRODUCT_NAME'],
      translations,
      currentYear: new Date().getFullYear(),
      fullname: lastOrder?.fullname || purchase.user.displayName || '',
      designUrl: `${process.env['FRONTEND_URI']}/${locale}/my-account/app-design`,
    };

    try {
      const logoBuffer = await fs.readFile(`${process.env['ASSETS_DIR']}/images/mail/logo.png`);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));
      const html = await this.templates.render('mails/app_design_enabled_html', mailParams);
      const text = await this.templates.render('mails/app_design_enabled_text', mailParams);

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: purchase.user.email,
        subject: this.translation.translate('mail.appDesignEnabledSubject', locale),
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments: [
          {
            contentType: 'image/png',
            filename: 'logo.png',
            data: logoBase64,
            isInline: true,
            cid: 'logo',
          },
        ],
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['REPLY_TO_EMAIL'],
      });

      await this.ses.send(
        new SendRawEmailCommand({ RawMessage: { Data: Buffer.from(rawEmail) } })
      );
    } catch (error) {
      console.error('Error sending App Designer confirmation email', error);
    }
  }

  /**
   * The invoice for a purchase made after an order (App Designer, extra
   * cards), in its own mail with the PDF attached. See src/upgradeInvoice.ts.
   */
  async sendUpgradeInvoiceEmail(
    invoice: {
      invoiceNumber: string;
      type: string;
      email: string;
      locale: string;
      customer: any;
      currency: string;
      amountCharged: number;
      createdAt: Date;
    },
    pdfPath: string
  ): Promise<void> {
    if (!this.ses) return;
    const locale = invoice.locale || 'en';
    // Site locale codes are not all BCP 47 (jp, cn, no); getIntlTag is the
    // business-document one and turns every other language into English.
    const intlTag =
      ({ en: 'en-GB', jp: 'ja-JP', cn: 'zh-CN', no: 'nb-NO' } as Record<string, string>)[locale] ||
      locale;
    const translations = await this.translation.getTranslationsByPrefix(locale, 'mail');
    const mailParams = {
      productName: process.env['PRODUCT_NAME'],
      translations,
      currentYear: new Date().getFullYear(),
      fullname: invoice.customer?.fullname || '',
      invoiceNumber: invoice.invoiceNumber,
      purchase: this.translation.translate(
        ({
          app_design: 'mail.upgradeInvoicePurchaseAppDesign',
          box: 'mail.upgradeInvoicePurchaseGiftBox',
          games: 'mail.upgradeInvoicePurchaseQRGames',
        } as Record<string, string>)[invoice.type] || 'mail.upgradeInvoicePurchaseExtraCards',
        locale
      ),
      date: new Intl.DateTimeFormat(intlTag, { dateStyle: 'long' }).format(invoice.createdAt),
      amountFormatted: new Intl.NumberFormat(intlTag, {
        style: 'currency',
        currency: invoice.currency,
      }).format(invoice.amountCharged),
    };

    const logoBuffer = await fs.readFile(`${process.env['ASSETS_DIR']}/images/mail/logo.png`);
    const pdfBuffer = await fs.readFile(pdfPath);
    const html = await this.templates.render('mails/upgrade_invoice_html', mailParams);
    const text = await this.templates.render('mails/upgrade_invoice_text', mailParams);

    const rawEmail = await this.renderRaw({
      from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
      to: invoice.email,
      subject: this.translation.translate('mail.upgradeInvoiceSubject', locale, {
        number: invoice.invoiceNumber,
      }),
      html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
      text,
      attachments: [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: this.wrapBase64(logoBuffer.toString('base64')),
          isInline: true,
          cid: 'logo',
        },
        {
          contentType: 'application/pdf',
          filename: `invoice-${invoice.invoiceNumber}.pdf`,
          data: this.wrapBase64(pdfBuffer.toString('base64')),
        },
      ],
      unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
      replyTo: process.env['REPLY_TO_EMAIL'],
    });

    // Let a failure reach the caller: it keeps `mailedAt` empty, so a
    // webhook replay tries again.
    await this.ses.send(new SendRawEmailCommand({ RawMessage: { Data: Buffer.from(rawEmail) } }));
  }

  public async renderRaw(
    params: MailParams,
    sendBCC: boolean = true
  ): Promise<string> {
    let attachmentString = '';

    // mail-layout swaps cid:logo for the cream logo in dark mode; that one is
    // attached here, once, rather than by every sender
    const attachments = [...params.attachments];
    if (params.html.includes('cid:logo_dark') && !attachments.some((a) => a.cid === 'logo_dark')) {
      const logoDark = await fs.readFile(`${process.env['ASSETS_DIR']}/images/mail/logo_dark.png`);
      attachments.push({
        contentType: 'image/png',
        filename: 'logo_dark.png',
        data: this.wrapBase64(logoDark.toString('base64')),
        isInline: true,
        cid: 'logo_dark',
      });
    }

    for (const attachment of attachments) {
      const contentDisposition = attachment.isInline
        ? `Content-Disposition: inline; filename="${attachment.filename}"\nContent-ID: <${attachment.cid}>`
        : `Content-Disposition: attachment; filename="${attachment.filename}"`;

      attachmentString += `
--MixedBoundaryString
Content-Type: ${attachment.contentType}
Content-Transfer-Encoding: base64
${contentDisposition}

${attachment.data}
`;
    }

    const replyToHeader = params.replyTo ? `Reply-To: ${params.replyTo}\n` : '';

    const rawEmail = `From: ${params.from}
To: ${params.to}
${
  process.env['ENVIRONMENT'] !== 'development' &&
  process.env['BCC_EMAIL'] &&
  sendBCC
    ? `Bcc: ${process.env['BCC_EMAIL']}\n`
    : ''
}Subject: ${params.subject}
${replyToHeader}MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="MixedBoundaryString"
List-Unsubscribe: <${process.env['UNSUBSCRIBE_EMAIL']}>

--MixedBoundaryString
Content-Type: multipart/alternative; boundary="AltBoundaryString"

--AltBoundaryString
Content-Type: text/plain; charset="UTF-8"
Content-Transfer-Encoding: 7bit

${params.text}

--AltBoundaryString
Content-Type: text/html; charset="UTF-8"
Content-Transfer-Encoding: 7bit

${params.html}

--AltBoundaryString--${attachmentString}
--MixedBoundaryString--`;

    return rawEmail;
  }

  async sendReviewEmail(payment: Payment): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const reviewLink = `${process.env['FRONTEND_URI']}/${payment.locale}/review/${payment.paymentId}`;
    const reviewLinkTrustPilot =
      'https://www.trustpilot.com/evaluate/qrsong.io';
    // Get the payment user
    const user = await prisma.user.findUnique({
      where: { id: payment.userId },
    });

    const unsubscribeLink = `${process.env['FRONTEND_URI']}/${payment.locale}/unsubscribe/${user?.hash}`;

    const mailParams = {
      payment,
      unsubscribeLink,
      reviewLink,
      reviewLinkTrustPilot,
      productName: process.env['PRODUCT_NAME'],
      translations: await this.translation.getTranslationsByPrefix(
        payment.locale,
        'mail'
      ),
      currentYear: new Date().getFullYear(),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render('mails/review_html', mailParams);
      const text = await this.templates.render('mails/review_text', mailParams);

      const subject = this.translation.translate(
        'mail.reviewMailSubject',
        payment.locale,
        {
          orderId: payment.orderId,
        }
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw({
        from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
        to: payment.email,
        subject,
        html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
        text,
        attachments,
        unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
        replyTo: process.env['REPLY_TO_EMAIL'],
      });

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);

      // Update reviewMailSent flag
      await prisma.payment.update({
        where: { id: payment.id },
        data: { reviewMailSent: true },
      });
    } catch (error) {
      console.error('Error while sending review email:', error);
    }
  }

  private wrapBase64(base64: string): string {
    return base64.replace(/(.{76})/g, '$1\n');
  }

  public async unsubscribe(hash: string): Promise<boolean> {
    try {
      // First try to find the user
      const user = await prisma.user.findUnique({
        where: { hash },
      });

      if (!user) {
        return false;
      }

      // Update the user if found
      await prisma.user.update({
        where: { id: user.id },
        data: {
          marketingEmails: false,
          sync: true, // Trigger sync to update Mail Octopus
        },
      });
      return true;
    } catch (error) {
      return false;
    }
  }

  public async sendVerificationEmail(
    email: string,
    fullname: string,
    companyName: string,
    verificationHash: string,
    locale: string,
    slug?: string
  ): Promise<void> {
    if (!this.ses) return;

    // The voting page is part of the site (/:lang/v/:slug), so every voter
    // gets the QRSong! mail, whatever the list's qrvote flag says.
    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;
    const templatePrefix = 'mails/qrvote_verification';
    const brandName = process.env['PRODUCT_NAME'];

    const verificationLink = `${process.env['FRONTEND_URI']}/${locale}/v/${slug}/verify/${verificationHash}`;

    // The closing every other mail ends with (partials/mail-closing).
    const translations = {
      ...(await this.translation.getTranslationsByPrefix(locale, 'verification')),
      greetings: this.translation.translate('mail.greetings', locale),
    };

    const mailParams = {
      fullname: fullname || email.split('@')[0],
      companyName,
      verificationLink,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        `${templatePrefix}_html`,
        mailParams
      );
      const text = await this.templates.render(
        `${templatePrefix}_text`,
        mailParams
      );

      const subject = `${this.translation.translate(
        'verification.subject',
        locale
      )} - ${brandName}`;

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw(
        {
          from: `${brandName} <${process.env['FROM_EMAIL']}>`,
          to: email,
          subject,
          html: html,
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['REPLY_TO_EMAIL'],
        },
        false // No BCC for verification emails
      );

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.blue.bold(`Verification email sent to ${white.bold(email)}`)
      );
    } catch (error) {
      console.error('Error while sending verification email:', error);
      this.logger.log(
        color.red.bold(
          `Failed to send verification email to ${white.bold(email)}: ${error}`
        )
      );
    }
  }

  private async completeUserInformation(): Promise<void> {
    try {
      this.logger.log(
        color.blue.bold('Completing user information from payment data')
      );

      // Get all users without country
      const usersWithoutCountry = await prisma.user.findMany({
        where: {
          country: null,
        },
        select: {
          id: true,
          email: true,
        },
      });

      if (usersWithoutCountry.length === 0) {
        this.logger.log(color.yellow.bold('No users without country found'));
        return;
      }

      this.logger.log(
        color.blue.bold(
          `Found ${white.bold(
            usersWithoutCountry.length
          )} users without country`
        )
      );

      // Update each user with country from their payments
      for (const user of usersWithoutCountry) {
        const payment = await prisma.payment.findFirst({
          where: {
            email: user.email,
            countrycode: { not: null },
          },
          orderBy: { createdAt: 'desc' },
          select: { countrycode: true },
        });

        if (payment && payment.countrycode) {
          await prisma.user.update({
            where: { id: user.id },
            data: {
              country: payment.countrycode,
              sync: true,
            },
          });
          this.logger.log(
            color.blue.bold(
              `Updated country for ${white.bold(user.email)} to ${white.bold(
                payment.countrycode
              )} and marked for sync`
            )
          );
        }
      }
    } catch (error: any) {
      this.logger.log(
        color.red(
          `Error completing user information: ${white.bold(error.message)}`
        )
      );
    }
  }

  /**
   * Flag users for Mail Octopus sync (sync=true) and trigger the upload.
   * If `limit` is provided, only that many users are flagged (picked from the
   * most recently created users that aren't already flagged); otherwise every
   * user is flagged. Useful for a one-off backfill (e.g. after introducing
   * new tags) or for testing with a small batch.
   *
   * Returns the number of users flagged. The actual upload runs in the
   * background — monitor logs for progress.
   */
  public async resyncMailOctopusContacts(
    limit?: number
  ): Promise<{ flagged: number }> {
    let flagged = 0;

    // Skip users in privileged groups (admin, companyadmin, …) —
    // mirrors the filter applied in uploadContacts so we don't leave their
    // sync flag permanently stuck on.
    const groupFilter = {
      UserGroupUser: {
        every: {
          UserGroup: { name: 'users' },
        },
      },
    };

    if (limit && limit > 0) {
      // Pick `limit` users that aren't already flagged, newest first.
      const candidates = await prisma.user.findMany({
        select: { id: true },
        where: { sync: false, ...groupFilter },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      if (candidates.length > 0) {
        const result = await prisma.user.updateMany({
          where: { id: { in: candidates.map((c) => c.id) } },
          data: { sync: true },
        });
        flagged = result.count;
      }
    } else {
      const result = await prisma.user.updateMany({
        where: { sync: false, ...groupFilter },
        data: { sync: true },
      });
      flagged = result.count;
    }

    this.logger.log(
      color.blue.bold(
        `Flagged ${white.bold(flagged)} user(s) for Mail Octopus sync${
          limit && limit > 0 ? ` (limit ${white.bold(limit)})` : ' (all)'
        }`
      )
    );

    // Fire and forget — uploadContacts can take a long time for large batches.
    this.uploadContacts(limit).catch((err) => {
      this.logger.log(
        color.red(
          `Mail Octopus resync upload failed: ${white.bold(err.message || err)}`
        )
      );
    });

    return { flagged };
  }

  public async uploadContacts(limit?: number): Promise<void> {
    try {
      this.logger.log(
        color.blue.bold('Starting daily contact upload to Mail Octopus')
      );

      // First complete user information
      await this.completeUserInformation();

      const listId = process.env['MAIL_OCTOPUS_LIST_ID'];
      const apiKey = process.env['MAIL_OCTOPUS_API_KEY'];

      if (!listId) {
        this.logger.log(
          color.yellow.bold(
            'Skipping contact upload - MAIL_OCTOPUS_LIST_ID is not configured'
          )
        );
        return;
      }

      // Known locales — used to explicitly clear stale locale-* tags when a
      // contact's locale changes (PUT only mutates tags listed in the payload).
      const knownLocales = Translation.ALL_LOCALES;

      // Only export contacts that aren't in any privileged group:
      // either no `user_in_groups` row at all, or every row links to the
      // "users" group (Prisma's `every` returns true for empty lists, so a
      // single condition covers both cases).
      const users = await prisma.user.findMany({
        select: {
          id: true,
          email: true,
          displayName: true,
          createdAt: true,
          marketingEmails: true,
          locale: true,
          country: true,
        },
        where: {
          sync: true,
          UserGroupUser: {
            every: {
              UserGroup: { name: 'users' },
            },
          },
        },
        ...(limit && limit > 0 ? { take: limit } : {}),
      });

      if (users.length === 0) {
        this.logger.log(color.yellow.bold('No users found to process'));
        return;
      }

      // For users with missing locale, try to fetch from their last payment and update
      for (const user of users) {
        if (!user.locale || user.locale.trim() === '') {
          const lastPayment = await prisma.payment.findFirst({
            where: { userId: user.id, locale: { not: '' } },
            orderBy: { createdAt: 'desc' },
            select: { locale: true },
          });
          if (lastPayment && lastPayment.locale) {
            await prisma.user.update({
              where: { id: user.id },
              data: { locale: lastPayment.locale },
            });
            user.locale = lastPayment.locale;
          }
        }
      }

      this.logger.log(
        color.blue.bold(
          `Processing list ${white.bold(listId)} with ${white.bold(
            users.length
          )} contact(s)`
        )
      );

      const processedEmails = new Set<string>();
      const apiUrl = `https://api.emailoctopus.com/lists/${listId}/contacts`;
      let successCount = 0;

      for (const user of users) {
        const locale = (user.locale || '').trim().toLowerCase();
        const country = (user.country || '').trim().toLowerCase();

        // Build tag map: set the current locale-* / country-* tag to true
        // and explicitly clear the others so locale/country changes propagate.
        const tags: { [key: string]: boolean } = {};
        for (const code of knownLocales) {
          tags[`locale-${code}`] = code === locale;
        }
        if (country) {
          tags[`country-${country}`] = true;
        }

        const payload = {
          email_address: user.email,
          fields: {
            FirstName: user.displayName,
            SignupDate: user.createdAt.toISOString(),
            Locale: user.locale || '',
            Country: user.country || '',
          },
          tags,
          status: user.marketingEmails ? 'subscribed' : 'unsubscribed',
        };

        try {
          await axios.put(apiUrl, payload, {
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
          });

          this.logger.log(
            color.blue.bold(
              `Successfully uploaded ${white.bold(user.email)} (${white.bold(
                locale || 'no-locale'
              )})`
            )
          );

          successCount++;
          processedEmails.add(user.email);

          // Wait 250ms before the next request to respect rate limiting
          await new Promise((resolve) => setTimeout(resolve, 250));
        } catch (err: any) {
          if (err.response?.status === 422) {
            // Invalid email or unprocessable content - log cleanly and mark as processed to stop retrying
            this.logger.log(
              color.yellow(
                `Skipping invalid contact ${white.bold(
                  user.email
                )}: ${white.bold(
                  err.response?.data?.detail || 'Unprocessable content'
                )}`
              )
            );
            processedEmails.add(user.email);
          } else {
            this.logger.log(
              color.red(
                `Error uploading ${white.bold(user.email)}: ${white.bold(
                  err.message
                )}`
              )
            );
          }

          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }

      this.logger.log(
        color.blue.bold(
          `Uploaded ${white.bold(successCount)} out of ${white.bold(
            users.length
          )} contacts`
        )
      );

      // Set sync to false for all successfully processed users
      if (processedEmails.size > 0) {
        await prisma.user.updateMany({
          where: {
            email: { in: Array.from(processedEmails) },
          },
          data: {
            sync: false,
          },
        });
      }

      this.logger.log(
        color.blue.bold(
          `Contact upload completed. Processed ${white.bold(
            processedEmails.size
          )} unique contacts`
        )
      );
    } catch (error: any) {
      this.logger.log(
        color.red(`Error during contact upload: ${white.bold(error.message)}`)
      );

      // Notify admin about the error through Pushover
      if (this.pushover) {
        await this.pushover.sendMessage(
          {
            title: `${process.env['PRODUCT_NAME']} Contact Upload Error`,
            message: `Error during daily contact upload: ${error.message}`,
            sound: 'falling',
          },
          '127.0.0.1'
        );
      }
    }
  }

  /**
   * Send a custom email to a customer
   * @param email The customer's email address
   * @param fullname The customer's full name
   * @param subject The email subject (already translated)
   * @param message The email message (already translated)
   * @param locale The target locale
   * @param options Files to attach, a different sender/Reply-To (the business
   *   inbox for company mail), escaping of the message and rethrowing, for a
   *   caller that has to tell the admin a send failed. `correctionLinks` adds
   *   a correction form button per playlist where the message says
   *   CORRECTION_FORM_MARKER, or under the message when it does not (a
   *   translation that lost the marker).
   */
  public async sendCustomMail(
    email: string,
    fullname: string,
    subject: string,
    message: string,
    locale: string = 'en',
    options: {
      attachments?: Array<{ filename: string; contentType: string; data: Buffer }>;
      fromEmail?: string;
      replyTo?: string;
      escapeMessage?: boolean;
      throwOnError?: boolean;
      correctionLinks?: Array<{ name: string; link: string }>;
    } = {}
  ): Promise<void> {
    if (!this.ses) {
      if (options.throwOnError) throw new Error('Mail is not configured (SES)');
      return;
    }

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    const correctionLinks = options.correctionLinks ?? [];
    const markerAt =
      correctionLinks.length > 0 ? message.indexOf(CORRECTION_FORM_MARKER) : -1;
    const messageBefore =
      markerAt === -1 ? message : message.slice(0, markerAt).trimEnd();
    const messageAfter =
      markerAt === -1 ? '' : message.slice(markerAt + CORRECTION_FORM_MARKER.length).trimStart();

    // Convert line breaks to HTML <br> tags for HTML version
    const toHtml = (text: string) =>
      (options.escapeMessage ? this.escapeHtml(text) : text).replace(/\n/g, '<br>');

    // Determine greeting based on locale
    const mailParams = {
      fullname: fullname || email.split('@')[0],
      greeting: this.translation.getGreeting(locale),
      message: toHtml(messageBefore),
      messageText: messageBefore, // Plain text version with \n preserved
      messageAfter: toHtml(messageAfter),
      messageTextAfter: messageAfter,
      correctionLinks,
      correctionTranslations:
        correctionLinks.length > 0
          ? await this.translation.getTranslationsByPrefix(locale, 'open_corrections')
          : {},
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/custom_email_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/custom_email_text',
        mailParams
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];
      for (const file of options.attachments ?? []) {
        attachments.push({
          contentType: file.contentType,
          // renderRaw writes the name into a plain header: ASCII, no quotes.
          filename: file.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_'),
          data: this.wrapBase64(file.data.toString('base64')),
        });
      }

      const fromEmail = options.fromEmail || process.env['INFO_EMAIL'];
      const rawEmail = await this.renderRaw(
        {
          from: `${process.env['PRODUCT_NAME']} <${fromEmail}>`,
          to: email,
          subject: this.encodeHeader(subject),
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: options.replyTo || process.env['INFO_EMAIL'],
        },
        true // BCC custom emails
      );

      const emailBuffer = Buffer.from(rawEmail);

      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.blue.bold(
          `Custom email sent to ${white.bold(email)}${
            options.attachments?.length
              ? ` with ${white.bold(String(options.attachments.length))} attachment(s)`
              : ''
          }`
        )
      );
    } catch (error) {
      console.error('Error while sending custom email:', error);
      this.logger.log(
        color.red.bold(
          `Failed to send custom email to ${white.bold(email)}: ${error}`
        )
      );
      if (options.throwOnError) throw error;
    }
  }

  /** RFC 2047 encoding for a header that is not plain ASCII (German umlauts). */
  private encodeHeader(value: string): string {
    const singleLine = value.replace(/[\r\n]+/g, ' ');
    return /^[\x20-\x7e]*$/.test(singleLine)
      ? singleLine
      : `=?UTF-8?B?${Buffer.from(singleLine, 'utf8').toString('base64')}?=`;
  }

  /**
   * Send a promotional sale notification email to the playlist creator.
   * @param email The creator's email address
   * @param displayName The creator's display name
   * @param playlistName The name of the playlist that was sold
   * @param creditedAmount The amount credited (e.g., 2.50)
   * @param totalBalance The total discount balance after this credit
   * @param discountCode The discount code they can use
   * @param shareLink The link to their playlist
   * @param setupLink The link to manage their promotional playlist
   * @param locale The user's locale (default: 'en')
   */
  public async sendPromotionalSaleEmail(
    email: string,
    displayName: string,
    playlistName: string,
    creditedAmount: number,
    totalBalance: number,
    discountCode: string,
    shareLink: string,
    setupLink: string | null,
    locale: string = 'en',
    quantity: number = 1
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    // Fetch translations for promotional sale mail
    const translations = this.replaceAmountPlaceholder(
      await this.translation.getTranslationsByPrefix(locale, 'promotional_email')
    );

    const mailParams = {
      fullname: displayName || email.split('@')[0],
      playlistName,
      creditedAmount: creditedAmount.toFixed(2),
      totalBalance: totalBalance.toFixed(2),
      discountCode,
      shareLink,
      setupLink,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
      quantity,
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/promotional_sale_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/promotional_sale_text',
        mailParams
      );

      const subject = this.translation.translate(
        'promotional_email.subject',
        locale
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw(
        {
          from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
          to: email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['REPLY_TO_EMAIL'],
        },
        true // BCC for promotional sale emails
      );

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.blue.bold(
          `Promotional sale email sent to ${white.bold(email)} for playlist ${white.bold(`"${playlistName}"`)}`
        )
      );
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Failed to send promotional sale email to ${white.bold(email)}: ${error}`
        )
      );
    }
  }

  /**
   * Send an email to notify a user that their promotional playlist has been approved
   * @param email The creator's email address
   * @param displayName The creator's display name
   * @param playlistName The name of the approved playlist
   * @param discountCode The discount code they can use
   * @param shareLink The link to their playlist
   * @param setupLink The link to manage their promotional playlist
   * @param locale The user's locale (default: 'en')
   */
  public async sendPromotionalApprovedEmail(
    email: string,
    displayName: string,
    playlistName: string,
    discountCode: string,
    shareLink: string,
    setupLink: string,
    locale: string = 'en'
  ): Promise<void> {
    if (!this.ses) return;

    const logoPath = `${process.env['ASSETS_DIR']}/images/mail/logo.png`;

    // Fetch translations for promotional approved mail
    const translations = this.replaceAmountPlaceholder(
      await this.translation.getTranslationsByPrefix(locale, 'promotional_approved')
    );

    // Build share text for social links
    const shareText = translations?.shareText
      ? `${translations.shareText} ${shareLink}`
      : `I created QR Music Quiz cards from my Spotify playlist! Scan the QR codes to hear the songs and guess the title. Check it out: ${shareLink}`;
    const encodedShareText = encodeURIComponent(shareText);

    // Social share links
    const whatsappLink = `https://wa.me/?text=${encodedShareText}`;
    const facebookLink = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareLink)}&quote=${encodedShareText}`;
    const instagramLink = `https://www.instagram.com/`;
    const twitterLink = `https://x.com/intent/tweet?text=${encodedShareText}`;

    const mailParams = {
      fullname: displayName || email.split('@')[0],
      playlistName,
      discountCode,
      shareLink,
      setupLink,
      whatsappLink,
      facebookLink,
      instagramLink,
      twitterLink,
      productName: process.env['PRODUCT_NAME'],
      currentYear: new Date().getFullYear(),
      translations,
    };

    try {
      // Read the logo file and convert it to Base64
      const logoBuffer = await fs.readFile(logoPath);
      const logoBase64 = this.wrapBase64(logoBuffer.toString('base64'));

      const html = await this.templates.render(
        'mails/promotional_approved_html',
        mailParams
      );
      const text = await this.templates.render(
        'mails/promotional_approved_text',
        mailParams
      );

      const subject = this.translation.translate(
        'promotional_approved.subject',
        locale
      );

      const attachments: Attachment[] = [
        {
          contentType: 'image/png',
          filename: 'logo.png',
          data: logoBase64,
          isInline: true,
          cid: 'logo',
        },
      ];

      const rawEmail = await this.renderRaw(
        {
          from: `${process.env['PRODUCT_NAME']} <${process.env['FROM_EMAIL']}>`,
          to: email,
          subject,
          html: html.replace('<img src="logo.png"', '<img src="cid:logo"'),
          text,
          attachments,
          unsubscribe: process.env['UNSUBSCRIBE_EMAIL']!,
          replyTo: process.env['REPLY_TO_EMAIL'],
        },
        true // Send BCC for promotional approval emails
      );

      const emailBuffer = Buffer.from(rawEmail);

      // Prepare and send the raw email
      const command = new SendRawEmailCommand({
        RawMessage: {
          Data: emailBuffer,
        },
      });

      await this.ses.send(command);
      this.logger.log(
        color.green.bold(
          `Promotional approval email sent to ${white.bold(email)} for playlist ${white.bold(`"${playlistName}"`)}`
        )
      );
    } catch (error) {
      this.logger.log(
        color.red.bold(
          `Failed to send promotional approval email to ${white.bold(email)}: ${error}`
        )
      );
    }
  }
}

export default Mail;
