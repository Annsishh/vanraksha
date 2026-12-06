import axios from 'axios';

// Sends risk-map messages to the patrol chat (RISKMAP_TELEGRAM_CHAT_ID) with
// the existing bot token. Plain text (no parse mode), so place names and
// reasons can never break the formatting.

type Post = (url: string, body: any, config?: any) => Promise<{ data: any }>;

export interface RiskSender {
  /** One message (a trigger). Throws on failure. */
  message(text: string): Promise<void>;
  /** Tonight's list as text, then every spot as a CSV file. Throws when the text fails; a failed file is only logged. */
  brief(text: string, csv: string, filename: string): Promise<void>;
}

const describe = (err: any) => err?.response?.data?.description ?? err?.message ?? String(err);

export function telegramRiskSender(opts: { token: string; chatId: string; post?: Post; log?: Pick<Console, 'warn'> }): RiskSender {
  const post: Post = opts.post ?? axios.post;
  const log = opts.log ?? console;
  const api = `https://api.telegram.org/bot${opts.token}`;
  const message = async (text: string) => {
    try {
      await post(`${api}/sendMessage`, { chat_id: opts.chatId, text, disable_web_page_preview: true }, { timeout: 15000 });
    } catch (err) {
      throw new Error(`Telegram: ${describe(err)}`);
    }
  };
  return {
    message,
    async brief(text, csv, filename) {
      await message(text);
      const form = new FormData();
      form.append('chat_id', opts.chatId);
      form.append('caption', 'Every spot of tonight\'s top 1% (CSV: open in a spreadsheet or a GPS app)');
      form.append('document', new Blob([csv], { type: 'text/csv' }), filename);
      // The text already went out: a failed attachment is logged, not retried as a whole brief
      await post(`${api}/sendDocument`, form, { timeout: 30000 })
        .catch((err) => log.warn(`[RiskMap] Spots CSV not sent to Telegram: ${describe(err)}`));
    },
  };
}
