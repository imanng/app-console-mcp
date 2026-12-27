import type { AdsConfig } from './config.ts';
import { ApiError, SignIn, withRetry } from './signin.ts';

export interface KeywordIdea {
  text: string;
  closeVariants?: string[];
  keywordIdeaMetrics?: { avgMonthlySearches?: string; competition?: string; competitionIndex?: string };
}

export interface Constant {
  resourceName: string;
  name: string;
  code?: string;
}

const API = '/v26';
const SCOPE = 'https://www.googleapis.com/auth/adwords';
/** Google allows one planning request a second. */
const PLANNING_GAP_MS = 1100;
const MAX_PAGES = 5;

/**
 * Reads keyword data from the Google Ads API.
 * It only knows the queries below, so it has no way to create a campaign or spend money.
 */
export class GoogleAds {
  #load: () => AdsConfig;
  #config: AdsConfig | undefined;
  #signIn: SignIn;
  #languages: Constant[] | undefined;
  #nextPlanning = 0;

  constructor(load: () => AdsConfig) {
    this.#load = load;
    this.#signIn = new SignIn(() => this.#settings(), SCOPE);
  }

  /** Google returns ideas in no useful order, so every page is read before they are sorted. */
  async keywordIdeas(body: object): Promise<{ ideas: KeywordIdea[]; more: boolean }> {
    const ideas: KeywordIdea[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const page: { results?: KeywordIdea[]; nextPageToken?: string } = await this.#post(':generateKeywordIdeas', { ...body, pageToken }, true);
      ideas.push(...(page.results ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken && ++pages < MAX_PAGES);
    return { ideas, more: Boolean(pageToken) };
  }

  /** Finds a country by its two-letter code. */
  async country(code: string): Promise<Constant> {
    if (!/^[A-Z]{2}$/.test(code)) throw new Error('Give a two-letter country code such as US or VN.');
    const rows = await this.#search<{ geoTargetConstant: Constant }>(
      `SELECT geo_target_constant.resource_name, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.country_code = '${code}' AND geo_target_constant.target_type = 'Country' AND geo_target_constant.status = 'ENABLED'`,
    );
    if (!rows.length) throw new Error(`Google Ads has no country with the code ${code}.`);
    return rows[0]!.geoTargetConstant;
  }

  /** Finds a language by its code, such as "vi" or "zh_TW". */
  async language(wanted: string): Promise<Constant> {
    this.#languages ??= (
      await this.#search<{ languageConstant: Constant }>(
        'SELECT language_constant.resource_name, language_constant.name, language_constant.code FROM language_constant WHERE language_constant.targetable = TRUE',
      )
    ).map(row => row.languageConstant);
    const code = wanted.replace('-', '_').toLowerCase();
    const codeOf = (language: Constant) => language.code?.toLowerCase() ?? '';
    const exact = this.#languages.filter(l => codeOf(l) === code);
    const found = exact.length ? exact : this.#languages.filter(l => codeOf(l).startsWith(`${code}_`));
    if (found.length === 1) return found[0]!;
    if (!found.length) throw new Error(`Google Ads can't target the language "${wanted}".`);
    throw new Error(`"${wanted}" matches several languages: ${found.map(l => `${l.name} (${l.code})`).join(', ')}. Give one of these codes.`);
  }

  #settings(): AdsConfig {
    return (this.#config ??= this.#load());
  }

  async #search<T>(query: string): Promise<T[]> {
    const rows: T[] = [];
    let pageToken: string | undefined;
    do {
      const page: { results?: T[]; nextPageToken?: string } = await this.#post('/googleAds:search', { query, pageToken });
      rows.push(...(page.results ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return rows;
  }

  /** These are POST requests that only read, so it is safe to repeat them when Google is busy. */
  #post(method: string, body: object, planning = false): Promise<any> {
    return withRetry(async () => {
      const config = this.#settings();
      const token = await this.#signIn.token();
      if (planning) await this.#planningTurn();
      const res = await fetch(`${config.adsUrl}${API}/customers/${config.customerId}${method}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json',
          ...(config.loginCustomerId ? { 'login-customer-id': config.loginCustomerId } : {}),
        },
        body: JSON.stringify(body),
        redirect: 'error',
      });
      const text = await res.text();
      if (!res.ok) throw new ApiError(res.status, describeError(res.status, text, config));
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('Google Ads sent something other than JSON.');
      }
    });
  }

  async #planningTurn(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.#nextPlanning);
    this.#nextPlanning = at + PLANNING_GAP_MS;
    if (at > now) await new Promise(resolve => setTimeout(resolve, at - now));
  }
}

const NO_ACCESS = ['NOT_ADS_USER', 'USER_PERMISSION_DENIED', 'INVALID_LOGIN_CUSTOMER_ID_SERVING_CUSTOMER_ID_COMBINATION'];
const LEVEL_TOO_LOW = ['CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION', 'DEVELOPER_TOKEN_NOT_APPROVED', 'ACTION_NOT_PERMITTED', 'SERVICE_ACCESS_DENIED'];

function describeError(status: number, text: string, { email, customerId }: AdsConfig): string {
  let message = '';
  let errors: { errorCode?: Record<string, string>; message?: string }[] = [];
  try {
    const { error } = JSON.parse(text) as { error?: { message?: string; details?: { errors?: typeof errors }[] } };
    message = error?.message ?? '';
    errors = (error?.details ?? []).flatMap(d => d.errors ?? []);
  } catch {
    // Not Google's error format; the status alone has to do.
  }
  const codes = errors.flatMap(e => Object.values(e.errorCode ?? {}));
  const has = (...wanted: string[]) => codes.some(code => wanted.includes(code));
  const level = `Keyword ideas need Basic access; Explorer is not enough. Apply on the Google Ads API Overview page of the Google Cloud project that this key belongs to. If it already has Basic, raise the access of ${email} in the Google Ads account.`;
  const hint =
    has(...NO_ACCESS) ? `Add ${email} to Google Ads account ${customerId} under Admin > Access and security. If you added it to a manager account instead, put that account's number in config.json as "loginCustomerId".`
    : has('CUSTOMER_NOT_FOUND') ? 'Check "customerId" in config.json.'
    : has('MISSING_TOS') ? 'Accept the terms on the Google Ads API Overview page in Google Cloud.'
    : status === 429 ? 'Google allows one keyword request a second and a set number a day. Try again later.'
    : has(...LEVEL_TOO_LOW) ? level
    : status === 403 && !codes.length ? `Check that the Google Ads API is enabled in the key's Google Cloud project. ${level}`
    : '';
  const reasons = errors.length ? errors.map(e => `${e.message ?? ''} [${Object.values(e.errorCode ?? {}).join(', ')}]`).join(' ') : message;
  return `Google Ads refused this (${status}). ${reasons} ${hint}`.replace(/\s+/g, ' ').trim();
}
