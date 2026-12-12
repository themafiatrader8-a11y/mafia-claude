/**
 * "Popular connectors": the services from Claude's connector directory that publish a public,
 * official remote MCP server. Every URL here was checked on 2026-12-12 against the official MCP
 * Registry (registry.modelcontextprotocol.io, entry named after the vendor's own domain) or the
 * vendor's own developer docs. Nothing here is a paid plan of MAFIA CLAUDE: each one signs in to
 * YOUR account on that service, so that service's own free / paid limits apply.
 *
 * price:  free       = free to use (service has no paid wall for the basic tools)
 *         free_tier  = the service has a free plan with limits; bigger use needs their paid plan
 *         paid       = the service mainly sells credits/subscriptions (tiny trial at most)
 * auth:   oauth      = one-tap sign-in (dynamic client registration)
 *         oauth_app  = sign-in, but the service needs you to make a free "app" first and paste its
 *                      Client ID / Secret (it does not allow dynamic registration)
 *         key        = paste an API key / token from the service
 *         none       = nothing needed
 */
export type Price = 'free' | 'free_tier' | 'paid';
export type PopularAuth = 'oauth' | 'oauth_app' | 'key' | 'none';

export interface PopularConnector {
  key: string;
  name: string;
  description: string;
  category: 'research' | 'development' | 'productivity' | 'documents' | 'data' | 'business' | 'design' | 'media' | 'cloud' | 'automation';
  url: string;
  auth: PopularAuth;
  price: Price;
  priceNote: string;
  /** Where the URL was verified. */
  source: { kind: 'registry' | 'docs'; ref: string };
  /** For auth 'key': the header and how to get the key. */
  keyHeader?: { name: string; prefix: string; label: string; help: string };
  /** For auth 'oauth_app': where to create the app and what to set. */
  appHelp?: string;
  /** Honest caveat shown on the card. */
  note?: string;
}

const REG = (ref: string) => ({ kind: 'registry' as const, ref });
const DOCS = (ref: string) => ({ kind: 'docs' as const, ref });
const GOOGLE_HELP = 'Free: in Google Cloud Console make a project, enable this API and its MCP service, make an OAuth client of type "Web application" (tick "Use this client for an AI-powered agent"), add the Redirect URL shown below, and add your Gmail as a test user. Paste the Client ID and Secret here.';
const GOOGLE_DOCS = DOCS('https://developers.google.com/workspace/guides/configure-mcp-servers');
const MAY_REFUSE = 'This service may allow only apps it has approved. If its sign-in page refuses, it is their rule, not a bug here.';

export const POPULAR: PopularConnector[] = [
  // ---- One-tap sign-in ----
  { key: 'notion', name: 'Notion', description: 'Search, read and write your Notion pages and databases.', category: 'documents',
    url: 'https://mcp.notion.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Notion Free plan works', source: REG('com.notion/mcp') },
  { key: 'canva', name: 'Canva', description: 'Search, create and edit your Canva designs.', category: 'design',
    url: 'https://mcp.canva.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Canva Free works; Pro-only features stay Pro', source: REG('com.canva.mcp/mcp') },
  { key: 'atlassian', name: 'Atlassian (Jira & Confluence)', description: 'Jira issues and Confluence pages.', category: 'productivity',
    url: 'https://mcp.atlassian.com/v2/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Atlassian Free plan works', source: REG('com.atlassian/atlassian-mcp-server') },
  { key: 'linear', name: 'Linear', description: 'Find, create and update Linear issues and projects.', category: 'productivity',
    url: 'https://mcp.linear.app/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Linear Free plan works', source: REG('app.linear/linear') },
  { key: 'figma', name: 'Figma', description: 'Read Figma designs, components and variables.', category: 'design',
    url: 'https://mcp.figma.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Figma Starter has low limits', source: REG('com.figma.mcp/mcp'), note: MAY_REFUSE },
  { key: 'supabase', name: 'Supabase', description: 'Manage your Supabase projects, tables and SQL.', category: 'development',
    url: 'https://mcp.supabase.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Supabase Free plan works', source: REG('com.supabase/mcp') },
  { key: 'vercel', name: 'Vercel', description: 'Projects, deployments and logs on Vercel.', category: 'cloud',
    url: 'https://mcp.vercel.com', auth: 'oauth', price: 'free_tier', priceNote: 'Vercel Hobby (free) works', source: REG('com.vercel/vercel-mcp'), note: MAY_REFUSE },
  { key: 'zapier', name: 'Zapier', description: 'Run actions in thousands of apps through your Zapier account.', category: 'automation',
    url: 'https://mcp.zapier.com/api/v1/connect', auth: 'oauth', price: 'free_tier', priceNote: 'Zapier Free has a monthly task limit', source: REG('com.zapier/mcp') },
  { key: 'hubspot', name: 'HubSpot', description: 'Contacts, companies and deals in your HubSpot CRM.', category: 'business',
    url: 'https://mcp.hubspot.com', auth: 'oauth', price: 'free_tier', priceNote: 'HubSpot free CRM works', source: DOCS('https://developers.hubspot.com/docs/build-with-ai/remote-mcp-server'),
    note: `${MAY_REFUSE} If so, make a free HubSpot app and use "My own client ID".` },
  { key: 'firecrawl', name: 'Firecrawl', description: 'Search the web and scrape pages into clean text.', category: 'research',
    url: 'https://mcp.firecrawl.dev/v2/mcp-oauth', auth: 'oauth', price: 'free_tier', priceNote: 'Free daily limit; more needs credits', source: DOCS('https://docs.firecrawl.dev/mcp-server/connect') },
  { key: 'granola', name: 'Granola', description: 'Your meeting notes from Granola.', category: 'productivity',
    url: 'https://mcp.granola.ai/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Free plan: notes from the last 30 days', source: DOCS('https://docs.granola.ai/help-center/sharing/integrations/mcp') },
  { key: 'huggingface', name: 'Hugging Face', description: 'Search models, datasets, papers and Spaces.', category: 'research',
    url: 'https://huggingface.co/mcp?login', auth: 'oauth', price: 'free', priceNote: 'Free account', source: REG('co.huggingface/hf-mcp-server') },
  { key: 'webflow', name: 'Webflow', description: 'Edit your Webflow sites, pages and CMS.', category: 'design',
    url: 'https://mcp.webflow.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Webflow Starter (free) works', source: REG('com.webflow/mcp') },
  { key: 'wix', name: 'Wix', description: 'Manage your Wix sites, store and bookings.', category: 'business',
    url: 'https://mcp.wix.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Free Wix site works', source: REG('com.wix/mcp') },
  { key: 'stripe', name: 'Stripe', description: 'Customers, payments, invoices and Stripe docs.', category: 'business',
    url: 'https://mcp.stripe.com', auth: 'oauth', price: 'free', priceNote: 'Free to connect (Stripe takes its usual payment fees)', source: REG('com.stripe/mcp') },
  { key: 'zoom', name: 'Zoom Meetings', description: 'Your Zoom meetings, recordings and summaries.', category: 'productivity',
    url: 'https://mcp.zoom.us/mcp/meeting/streamable', auth: 'oauth', price: 'free_tier', priceNote: 'Zoom Basic (free); AI summaries need a paid plan', source: REG('io.github.zoom/zoom-meetings'), note: MAY_REFUSE },
  { key: 'airtable', name: 'Airtable', description: 'Read and update your Airtable bases and records.', category: 'data',
    url: 'https://mcp.airtable.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Airtable Free plan works (with its record limits)', source: REG('com.airtable/mcp'), note: MAY_REFUSE },
  { key: 'railway', name: 'Railway', description: 'Projects, services, deployments and logs on Railway.', category: 'cloud',
    url: 'https://mcp.railway.com/', auth: 'oauth', price: 'free_tier', priceNote: 'Railway trial / free credits; real hosting is paid by Railway', source: REG('com.railway/mcp'), note: MAY_REFUSE },
  { key: 'taskaid', name: 'Taskaid', description: 'Tasks and projects you and your agents share in Taskaid.', category: 'productivity',
    url: 'https://taskaid.ai/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Limits depend on your Taskaid plan', source: REG('ai.taskaid/taskaid'), note: MAY_REFUSE },
  { key: 'vidiq', name: 'vidIQ', description: 'YouTube, Instagram and TikTok research and ideas.', category: 'media',
    url: 'https://mcp.vidiq.com/mcp', auth: 'oauth', price: 'free_tier', priceNote: 'Free vidIQ account has limits; more data needs a vidIQ plan', source: REG('com.vidiq/mcp'), note: MAY_REFUSE },
  { key: 'cloudflare-docs', name: 'Cloudflare Docs', description: 'Search Cloudflare documentation.', category: 'development',
    url: 'https://docs.mcp.cloudflare.com/mcp', auth: 'none', price: 'free', priceNote: 'Free, no account', source: REG('com.cloudflare.mcp/mcp') },

  // ---- Paid services (they sell credits; connecting is free, using them spends your credits) ----
  { key: 'elevenlabs', name: 'ElevenLabs', description: 'Voices, speech, transcription and sound.', category: 'media',
    url: 'https://api.us.elevenlabs.io/v1/mcp', auth: 'oauth', price: 'paid', priceNote: 'Free plan has small monthly credits; more is paid', source: REG('io.elevenlabs/mcp') },
  { key: 'picsart', name: 'Picsart', description: 'Generate and edit images, video and audio.', category: 'media',
    url: 'https://api.picsart.com/gen-ai/mcp', auth: 'oauth', price: 'paid', priceNote: 'Uses Picsart credits', source: REG('com.picsart.api/gen-ai') },
  { key: 'videodb', name: 'VideoDB', description: 'Watch, search, clip and caption videos.', category: 'media',
    url: 'https://mcp.videodb.io/mcp', auth: 'oauth', price: 'paid', priceNote: 'Uses VideoDB credits (small trial)', source: REG('io.videodb/videodb') },
  { key: 'windsor', name: 'Windsor.ai', description: 'Marketing and social media data from 325+ platforms.', category: 'data',
    url: 'https://mcp.windsor.ai/sse', auth: 'oauth', price: 'paid', priceNote: 'Free trial, then a Windsor plan', source: REG('ai.windsor/windsor-mcp') },

  // ---- Paste a key ----
  { key: 'monday', name: 'monday.com', description: 'Boards, items and updates in monday.com.', category: 'productivity',
    url: 'https://mcp.monday.com/mcp', auth: 'key', price: 'free_tier', priceNote: 'monday Free plan works', source: REG('com.monday/monday.com'),
    keyHeader: { name: 'Authorization', prefix: 'Bearer ', label: 'monday.com API token', help: 'monday.com → your avatar → Developers → My access tokens → Copy.' } },
  { key: 'speko', name: 'Speko', description: 'Voice AI agents, calls and transcripts.', category: 'media',
    url: 'https://mcp.speko.ai/mcp', auth: 'key', price: 'paid', priceNote: 'Uses Speko credits', source: REG('ai.speko/mcp'),
    keyHeader: { name: 'Authorization', prefix: 'Bearer ', label: 'Speko API key (sk_…)', help: 'Speko dashboard → API keys → Create.' } },

  { key: 'github', name: 'GitHub', description: 'Repositories, code, issues, pull requests and Actions.', category: 'development',
    url: 'https://api.githubcopilot.com/mcp/', auth: 'key', price: 'free', priceNote: 'Free with a GitHub account', source: DOCS('https://github.com/github/github-mcp-server'),
    keyHeader: { name: 'Authorization', prefix: 'Bearer ', label: 'GitHub personal access token', help: 'github.com → Settings → Developer settings → Personal access tokens → Fine-grained → choose the repos and permissions you allow → Generate.' } },

  // ---- Sign-in with your own free app (no dynamic registration at these services) ----
  { key: 'gmail', name: 'Gmail', description: 'Search and read your email, draft replies.', category: 'productivity',
    url: 'https://gmailmcp.googleapis.com/mcp/v1', auth: 'oauth_app', price: 'free', priceNote: 'Free (your own free Google Cloud project)', source: GOOGLE_DOCS, appHelp: GOOGLE_HELP },
  { key: 'google-drive', name: 'Google Drive', description: 'Find and read files in your Drive.', category: 'documents',
    url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'oauth_app', price: 'free', priceNote: 'Free (your own free Google Cloud project)', source: GOOGLE_DOCS, appHelp: GOOGLE_HELP },
  { key: 'google-calendar', name: 'Google Calendar', description: 'See and plan events in your calendar.', category: 'productivity',
    url: 'https://calendarmcp.googleapis.com/mcp/v1', auth: 'oauth_app', price: 'free', priceNote: 'Free (your own free Google Cloud project)', source: GOOGLE_DOCS, appHelp: GOOGLE_HELP },
  { key: 'google-docs', name: 'Google Docs', description: 'Read and write Google Docs.', category: 'documents',
    url: 'https://docsmcp.googleapis.com/mcp/v1', auth: 'oauth_app', price: 'free', priceNote: 'Free (your own free Google Cloud project)', source: GOOGLE_DOCS, appHelp: GOOGLE_HELP },
  { key: 'google-sheets', name: 'Google Sheets', description: 'Read and update spreadsheets.', category: 'data',
    url: 'https://sheetsmcp.googleapis.com/mcp/v1', auth: 'oauth_app', price: 'free', priceNote: 'Free (your own free Google Cloud project)', source: GOOGLE_DOCS, appHelp: GOOGLE_HELP },
  { key: 'asana', name: 'Asana', description: 'Tasks, projects and goals in Asana.', category: 'productivity',
    url: 'https://mcp.asana.com/v2/mcp', auth: 'oauth_app', price: 'free_tier', priceNote: 'Asana Personal (free) works', source: DOCS('https://developers.asana.com/docs/connecting-mcp-clients-to-asanas-v2-server'),
    appHelp: 'Free: Asana developer console → create an MCP app → add the Redirect URL shown below → copy its Client ID and Secret here.' },
  { key: 'box', name: 'Box', description: 'Search and read files in Box.', category: 'documents',
    url: 'https://mcp.box.com', auth: 'oauth_app', price: 'free_tier', priceNote: 'Box free account works', source: DOCS('https://developer.box.com/guides/box-mcp/remote/'),
    appHelp: 'Box Admin Console → Integrations → Box MCP server → Additional Configuration: add the Redirect URL shown below and copy the Client ID and Secret here.' },
];

/** Directory connectors with no public server anyone can connect to (said plainly, not hidden). */
export const NOT_AVAILABLE: { name: string; reason: string }[] = [
  { name: 'Slack', reason: 'Slack\'s MCP server only accepts apps Slack has approved as partners.' },
  { name: 'Microsoft 365 (Outlook, OneDrive, Teams)', reason: 'No public Microsoft 365 MCP server for outside apps was found; Claude\'s one is built only for Claude.' },
  { name: 'Spotify', reason: 'No official Spotify MCP server was found.' },
  { name: 'Shopify', reason: 'Shopify\'s official MCP servers run per store or on your computer, not as one public sign-in server.' },
  { name: 'PubMed', reason: 'No official public PubMed MCP server was found. The free Web search tool can still read PubMed pages.' },
  { name: 'Cardboard', reason: 'No public Cardboard MCP server address was found for outside apps.' },
  { name: 'ClickUp', reason: 'No official ClickUp MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Superhuman Mail', reason: 'No official Superhuman MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Fastmail', reason: 'No official Fastmail MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Adobe', reason: 'No official Adobe MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Beautiful.ai', reason: 'No official Beautiful.ai MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'OpusClip', reason: 'No official OpusClip MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Mailchimp', reason: 'No official Mailchimp MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'ActiveCampaign', reason: 'No official ActiveCampaign MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Salesforce', reason: 'No official Salesforce MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'Bitbucket', reason: 'No official Bitbucket MCP server for outside apps was found in the MCP Registry (checked 2026-12-12). Jira and Confluence work through the Atlassian connector.' },
  { name: 'FactSet', reason: 'No official FactSet MCP server for outside apps was found in the MCP Registry (checked 2026-12-12). FactSet data also needs a paid FactSet subscription.' },
  { name: 'Dovetail', reason: 'No official Dovetail MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'RailCore', reason: 'No official RailCore MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
  { name: 'AllTrails', reason: 'No official AllTrails MCP server for outside apps was found in the MCP Registry (checked 2026-12-12).' },
];

export function getPopular(key: string): PopularConnector | undefined {
  return POPULAR.find((p) => p.key === key);
}
