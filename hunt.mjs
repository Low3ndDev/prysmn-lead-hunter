#!/usr/bin/env bun
/**
 * Prysmn Lead Hunter
 * 
 * Finds trades businesses in a given area using web search,
 * scrapes their websites for contact info and service details,
 * and outputs a structured lead report.
 * 
 * Usage:
 *   bun run hunt.mjs --trade "electrician" --suburb "Sunbury" --state "VIC" [options]
 * 
 * Options:
 *   --num <number>     Max search results (default: 20)
 *   --output <file>    Save JSON report to file (default: lead-report.json)
 *   --no-scrape        Skip website scraping (search only, much faster)
 *   --scrape-limit <n> Max websites to scrape (default: 5)
 *   --delay <ms>       Delay between scrape requests in ms (default: 2000)
 *   --min-delay <ms>   Min delay between requests (default: 1500)
 * 
 * Examples:
 *   bun run hunt.mjs --trade "plumber" --suburb "Melbourne" --state "VIC"
 *   bun run hunt.mjs --trade "landscaper" --suburb "Gold Coast" --state "QLD" --num 20 --no-scrape
 *   bun run hunt.mjs --trade "electrician" --suburb "Sunbury" --state "VIC" --scrape-limit 10
 */

import ZAI from 'z-ai-web-dev-sdk';

// ─── CLI Args ────────────────────────────────────────────────────────────────

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    trade: '',
    suburb: '',
    state: '',
    num: 20,
    output: 'lead-report.json',
    noScrape: false,
    scrapeLimit: 5,
    delay: 2000,
    minDelay: 1500,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--trade': opts.trade = args[++i]; break;
      case '--suburb': opts.suburb = args[++i]; break;
      case '--state': opts.state = args[++i]; break;
      case '--num': opts.num = parseInt(args[++i]) || 20; break;
      case '--output': opts.output = args[++i]; break;
      case '--no-scrape': opts.noScrape = true; break;
      case '--scrape-limit': opts.scrapeLimit = parseInt(args[++i]) || 5; break;
      case '--delay': opts.delay = parseInt(args[++i]) || 2000; break;
      case '--min-delay': opts.minDelay = parseInt(args[++i]) || 1500; break;
      case '--help': case '-h':
        console.log(`
Prysmn Lead Hunter — Find trades businesses and profile their websites

Usage:
  bun run hunt.mjs --trade <trade> --suburb <suburb> --state <state> [options]

Required:
  --trade <trade>         Trade type (e.g., "electrician", "plumber", "landscaper")
  --suburb <suburb>       Suburb name (e.g., "Sunbury", "Melbourne")
  --state <state>         State code (e.g., "VIC", "NSW", "QLD")

Options:
  --num <number>          Max search results (default: 20)
  --output <file>         Output JSON file (default: lead-report.json)
  --no-scrape             Skip website scraping (faster, search only)
  --scrape-limit <n>      Max websites to scrape (default: 5)
  --delay <ms>            Max delay between scrapes in ms (default: 2000)
  --min-delay <ms>        Min delay between scrapes in ms (default: 1500)
`);
        process.exit(0);
    }
  }

  if (!opts.trade || !opts.suburb || !opts.state) {
    console.error('ERROR: --trade, --suburb, and --state are required.\n');
    console.error('Usage: bun run hunt.mjs --trade "electrician" --suburb "Sunbury" --state "VIC"\n');
    process.exit(1);
  }

  return opts;
}

// ─── Filters ─────────────────────────────────────────────────────────────────

const DIRECTORY_DOMAINS = [
  'yellowpages.com.au', 'truelocal.com.au', 'hipages.com.au',
  'airtasker.com', 'oneflare.com.au', 'gumtree.com.au',
  'whereis.com', 'hotfrog.com.au', 'localsearch.com.au',
  'facebook.com', 'instagram.com', 'linkedin.com',
  'twitter.com', 'yelp.com.au', 'yelp.com', 'womow.com.au',
  'productreview.com.au',
];

// Domains that are supply stores, not service businesses
const SUPPLY_STORE_DOMAINS = [
  'middys.com.au', 'reed.com.au', 'bunnings.com.au',
  'jameshardie.com.au', 'carbontech.com.au',
];

const TRADE_KEYWORDS = {
  electrician: ['electrical', 'electrician', 'solar', 'switchboard', 'rewiring', 'power', 'wiring'],
  plumber: ['plumbing', 'plumber', 'drain', 'hot water', 'gas fitting', 'blocked'],
  landscaper: ['landscaping', 'landscaper', 'garden', 'lawn', 'paving', 'retaining', 'outdoor'],
  painter: ['painting', 'painter', 'rendering', 'plastering'],
  cleaner: ['cleaning', 'cleaner', 'maid', 'bond', 'end of lease'],
  builder: ['building', 'builder', 'construction', 'renovation', 'extension', 'deck'],
  roofer: ['roofing', 'roofer', 'gutter', 'roof repair', 'restoration'],
  hvac: ['air conditioning', 'heating', 'cooling', 'hvac', 'refrigeration', 'aircon'],
  carpenter: ['carpentry', 'carpenter', 'joinery', 'timber', 'decking', 'flooring'],
};

function isDirectoryListing(result) {
  const host = result.host_name?.toLowerCase() || '';
  return DIRECTORY_DOMAINS.some(d => host.includes(d));
}

function isSupplyStore(result) {
  const host = result.host_name?.toLowerCase() || '';
  return SUPPLY_STORE_DOMAINS.some(d => host.includes(d));
}

function extractBusinessName(result) {
  let name = result.name || '';
  // Remove common suffixes from search titles
  name = name.replace(/\s*[-|–].*$/, '').trim();
  name = name.replace(/\d+\s*(Best|Local)?\s*/i, '').trim();
  name = name.replace(/\s*(in|at|near)\s+.*/i, '').trim();
  name = name.replace(/\s*(Results?|Find|Search)\s*$/i, '').trim();
  return name;
}

function isRealBusinessWebsite(result) {
  // Must have a real domain (not just a directory listing)
  if (isDirectoryListing(result)) return false;
  // Must have a .com.au or .au domain, or at least a proper domain
  const host = result.host_name?.toLowerCase() || '';
  if (!host || host.length < 4) return false;
  return true;
}

function extractPhoneFromHTML(html) {
  // Only look in context where phones actually appear (tel: links, phone labels, structured data)
  const phones = new Set();

  // Helper: normalize and format an AU phone number
  function normalizePhone(raw) {
    let phone = raw.replace(/[^0-9+]/g, '');
    if (phone.startsWith('+61')) phone = '0' + phone.slice(3);
    else if (phone.startsWith('61') && !phone.startsWith('0')) phone = '0' + phone.slice(2);
    // Handle 1300/1800 numbers (10 digits starting with 13/18)
    if (/^(13|18|1300|1800)/.test(phone) && phone.length >= 10) {
      if (phone.startsWith('13') && phone.length === 10) {
        phone = phone.replace(/(\d{4})(\d{3})(\d{3})/, '$1 $2 $3');
      } else if (phone.startsWith('1800') && phone.length === 10) {
        phone = phone.replace(/(\d{4})(\d{3})(\d{3})/, '$1 $2 $3');
      } else if (phone.startsWith('1300') && phone.length === 10) {
        phone = phone.replace(/(\d{4})(\d{3})(\d{3})/, '$1 $2 $3');
      }
      return phone;
    }
    // Standard AU numbers
    if (phone.length === 10) {
      if (phone.startsWith('04')) phone = phone.replace(/(\d{4})(\d{3})(\d{3})/, '$1 $2 $3');
      else phone = phone.replace(/(\d)(\d{4})(\d{4})/, '$1 $2 $3');
      return phone;
    }
    return null;
  }

  let match;

  // 1. tel: links — most reliable
  const telPattern = /tel:([+]?[0-9\s.-]{8,20})/gi;
  while ((match = telPattern.exec(html)) !== null) {
    const phone = normalizePhone(match[1]);
    if (phone) phones.add(phone);
  }

  // 2. JSON-LD / schema.org structured data
  const jsonLdPattern = /"telephone"\s*:\s*"([^"]+)"/gi;
  while ((match = jsonLdPattern.exec(html)) !== null) {
    const phone = normalizePhone(match[1]);
    if (phone) phones.add(phone);
  }

  // 3. Visible phone labels near the top of page (first 5000 chars)
  const headSection = html.slice(0, 5000);
  const visiblePhonePattern = /(?:phone|call|tel|telephone)[:\s<"]+([0-9][\s.]*[0-9]{7,14})/gi;
  while ((match = visiblePhonePattern.exec(headSection)) !== null) {
    const phone = normalizePhone(match[1]);
    if (phone) phones.add(phone);
  }

  return [...phones];
}

function extractEmailFromHTML(html) {
  const emails = new Set();
  const pattern = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const email = match[0].toLowerCase();
    // Filter out non-business emails
    if (!email.includes('example.') && !email.includes('domain.') && 
        !email.includes('wixpress.') && !email.includes('gmail.com') &&
        !email.includes('yahoo.') && !email.includes('hotmail.') &&
        !email.startsWith('info@') === false || email.startsWith('info@')) {
      // Keep business emails
      emails.add(email);
    }
    // Also keep info@ emails even though filtered above
    if (email.startsWith('info@') || email.startsWith('admin@') || 
        email.startsWith('contact@') || email.startsWith('office@') ||
        email.startsWith('sales@') || email.startsWith('hello@')) {
      emails.add(email);
    }
  }
  return [...emails].filter(e => !e.includes('wixpress.') && !e.includes('sentry.') && 
                               !e.includes('google.') && !e.includes('wordpress.'));
}

function extractServicesFromHTML(html, trade) {
  const services = new Set();
  const keywords = TRADE_KEYWORDS[trade.toLowerCase()] || TRADE_KEYWORDS[trade.toLowerCase().replace(/\s/g, '')];
  
  if (!keywords) return [];

  // Look for service mentions in headings and paragraphs
  const headingPattern = /<[hH][1-6][^>]*>(.*?)<\/[hH][1-6]>/g;
  const paraPattern = /<p[^>]*>(.*?)<\/p>/gi;
  const listPattern = /<li[^>]*>(.*?)<\/li>/gi;

  const allPatterns = [headingPattern, paraPattern, listPattern];
  for (const pattern of allPatterns) {
    let match;
    const re = new RegExp(pattern.source, pattern.flags);
    while ((match = re.exec(html)) !== null) {
      const text = match[1].replace(/<[^>]*>/g, '').trim();
      for (const kw of keywords) {
        if (text.toLowerCase().includes(kw) && text.length < 200) {
          // Clean up the text
          const cleaned = text.replace(/\s+/g, ' ').trim();
          if (cleaned.length > 5) {
            services.add(cleaned);
          }
        }
      }
    }
  }

  return [...services].slice(0, 10); // Top 10 service mentions
}

function detectTechStack(html) {
  const tech = [];
  const lower = html.toLowerCase();

  // CMS detection
  if (lower.includes('wp-content') || lower.includes('wp-json') || lower.includes('wordpress')) tech.push('WordPress');
  if (lower.includes('shopify')) tech.push('Shopify');
  if (lower.includes('wix.com') || lower.includes('wixstatic')) tech.push('Wix');
  if (lower.includes('squarespace')) tech.push('Squarespace');
  if (lower.includes('webflow')) tech.push('Webflow');

  // Builder plugins
  if (lower.includes('elementor')) tech.push('Elementor');
  if (lower.includes('divi')) tech.push('Divi');
  if (lower.includes('fl-builder') || lower.includes('beaver-builder')) tech.push('Beaver Builder');

  // Theme indicators
  if (lower.includes('astra-theme') || lower.includes('astra')) tech.push('Astra Theme');
  if (lower.includes('generatepress')) tech.push('GeneratePress');
  if (lower.includes('avada')) tech.push('Avada');

  // Booking / CRM
  if (lower.includes('servicetitan')) tech.push('ServiceTitan');
  if (lower.includes('leadconnectorhq.com') || lower.includes('gohighlevel')) tech.push('GoHighLevel / GHL');
  if (lower.includes('jobber')) tech.push('Jobber');
  if (lower.includes('housecallpro')) tech.push('Housecall Pro');
  if (lower.includes('acuityscheduling') || lower.includes('acuity')) tech.push('Acuity Scheduling');
  if (lower.includes('calendly')) tech.push('Calendly');

  // Analytics
  if (lower.includes('google-analytics') || lower.includes('gtag') || lower.includes('googletagmanager')) tech.push('Google Analytics');
  if (lower.includes('facebook pixel') || lower.includes('fbevents')) tech.push('Facebook Pixel');

  // Chat widgets
  if (lower.includes('tawk.to') || lower.includes('tawkto')) tech.push('Tawk.to Chat');
  if (lower.includes('livechatinc') || lower.includes('livechat')) tech.push('LiveChat');
  if (lower.includes('intercom')) tech.push('Intercom');

  // Trust indicators
  if (lower.includes('trustindex') || lower.includes('trustpilot')) tech.push('Review Widget');
  if (lower.includes('google-business') || lower.includes('google_my_business')) tech.push('Google Business');

  return tech;
}

function assessWebsiteQuality(html, url) {
  const score = { total: 0, max: 0, factors: [] };
  const lower = html.toLowerCase();

  // Has contact phone
  score.max += 15;
  if (extractPhoneFromHTML(html).length > 0) {
    score.total += 15;
    score.factors.push('Has phone number');
  }

  // Has contact form
  score.max += 10;
  if (lower.includes('wpcf7') || lower.includes('contact-form') || lower.includes('contact_form') || 
      lower.includes('gravityform') || lower.includes('cf7') || lower.includes('formidable')) {
    score.total += 10;
    score.factors.push('Has contact form');
  }

  // Has email
  score.max += 5;
  if (extractEmailFromHTML(html).length > 0) {
    score.total += 5;
    score.factors.push('Has email');
  }

  // Has services section
  score.max += 10;
  if (lower.includes('service') || lower.includes('what we do') || lower.includes('our services')) {
    score.total += 10;
    score.factors.push('Has services section');
  }

  // Has testimonials/reviews
  score.max += 10;
  if (lower.includes('testimonial') || lower.includes('review') || lower.includes('customer') || lower.includes('trustpilot')) {
    score.total += 10;
    score.factors.push('Has testimonials/reviews');
  }

  // Has booking/scheduling
  score.max += 15;
  if (lower.includes('book') || lower.includes('appointment') || lower.includes('schedule') || lower.includes('calendly')) {
    score.total += 15;
    score.factors.push('Has booking/scheduling');
  }

  // Is mobile responsive
  score.max += 10;
  if (lower.includes('viewport') || lower.includes('responsive') || lower.includes('mobile')) {
    score.total += 10;
    score.factors.push('Mobile responsive');
  }

  // Has analytics (sign of seriousness)
  score.max += 5;
  if (lower.includes('google-analytics') || lower.includes('gtag') || lower.includes('googletagmanager')) {
    score.total += 5;
    score.factors.push('Uses analytics');
  }

  // Has live chat
  score.max += 10;
  if (lower.includes('tawk.to') || lower.includes('livechat') || lower.includes('intercom') || lower.includes('chat-widget')) {
    score.total += 10;
    score.factors.push('Has live chat');
  }

  // Uses GHL (already a customer — skip)
  score.max += 0;
  if (lower.includes('leadconnectorhq.com') || lower.includes('gohighlevel')) {
    score.factors.push('WARNING: Already uses GHL');
  }

  // Has a modern CMS (not just static HTML)
  score.max += 10;
  if (lower.includes('wordpress') || lower.includes('elementor') || lower.includes('shopify')) {
    score.total += 10;
    score.factors.push('Modern CMS');
  }

  score.percentage = Math.round((score.total / score.max) * 100);
  return score;
}

function getLeadPriority(quality) {
  if (quality.percentage >= 70) return 'HIGH';
  if (quality.percentage >= 40) return 'MEDIUM';
  return 'LOW';
}

// ─── Main Pipeline ───────────────────────────────────────────────────────────

const sleep = (ms) => new Promise(resolve => {
  const jitter = Math.floor(Math.random() * (opts.delay - opts.minDelay));
  setTimeout(resolve, ms + jitter);
});

async function searchBusinesses(zai, opts) {
  const query = `${opts.trade} ${opts.suburb} ${opts.state}`;
  console.log(`\n🔍 Searching for: "${query}" (${opts.num} results)\n`);

  const results = await zai.functions.invoke('web_search', {
    query,
    num: opts.num,
  });

  console.log(`   Found ${results.length} raw results\n`);
  return results;
}

function filterAndRankLeads(searchResults, trade) {
  const leads = [];

  for (const result of searchResults) {
    const isDir = isDirectoryListing(result);
    const isStore = isSupplyStore(result);
    const isReal = isRealBusinessWebsite(result);
    const name = extractBusinessName(result);

    leads.push({
      name,
      url: result.url,
      host: result.host_name,
      snippet: result.snippet || '',
      isDirectory: isDir,
      isSupplyStore: isStore,
      isRealBusiness: isReal,
      source: 'web_search',
    });
  }

  // Separate directories/stores from real businesses
  const directories = leads.filter(l => l.isDirectory);
  const stores = leads.filter(l => l.isSupplyStore && !l.isDirectory);
  const businesses = leads.filter(l => !l.isDirectory && !l.isSupplyStore && l.isRealBusiness);

  console.log(`   📁 Directory listings: ${directories.length} (excluded)`);
  console.log(`   🏪 Supply stores:     ${stores.length} (excluded)`);
  console.log(`   🏢 Business websites:  ${businesses.length}\n`);

  return { directories, stores, businesses };
}

async function scrapeAndProfile(zai, business, trade) {
  console.log(`   📡 Scraping ${business.host}...`);

  try {
    const result = await zai.functions.invoke('page_reader', {
      url: business.url,
    });

    const html = result?.data?.html || result?.html || '';
    if (!html || html.length < 100) {
      console.log(`      ⚠️  Empty or blocked response`);
      return { ...business, scrapeSuccess: false, error: 'Empty response' };
    }

    const phones = extractPhoneFromHTML(html);
    const emails = extractEmailFromHTML(html);
    const services = extractServicesFromHTML(html, trade);
    const techStack = detectTechStack(html);
    const quality = assessWebsiteQuality(html, business.url);
    const priority = getLeadPriority(quality);

    // Extract title from meta
    const titleMatch = html.match(/<title[^>]*>(.*?)<\/title>/i);
    const title = titleMatch ? titleMatch[1].trim() : business.name;

    // Extract meta description
    const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["'](.*?)["']/i) ||
                      html.match(/<meta[^>]*content=["'](.*?)["'][^>]*name=["']description["']/i);
    const description = descMatch ? descMatch[1].trim() : business.snippet;

    console.log(`      ✅ ${title}`);
    console.log(`         Phone: ${phones.length > 0 ? phones.join(', ') : 'not found'}`);
    console.log(`         Email: ${emails.length > 0 ? emails.join(', ') : 'not found'}`);
    console.log(`         Tech:  ${techStack.join(', ') || 'unknown'}`);
    console.log(`         Score: ${quality.percentage}% [${priority}]`);

    return {
      ...business,
      scrapeSuccess: true,
      title,
      description,
      phones,
      emails,
      services,
      techStack,
      quality,
      priority,
      scrapedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.log(`      ❌ Failed: ${err.message}`);
    return { ...business, scrapeSuccess: false, error: err.message };
  }
}

// ─── Output ──────────────────────────────────────────────────────────────────

function printSummary(profiledLeads, opts) {
  const successful = profiledLeads.filter(l => l.scrapeSuccess);
  const highPriority = successful.filter(l => l.priority === 'HIGH');
  const medPriority = successful.filter(l => l.priority === 'MEDIUM');
  const lowPriority = successful.filter(l => l.priority === 'LOW');
  const ghlExisting = successful.filter(l => l.techStack.some(t => t.includes('GHL')));

  console.log('\n══════════════════════════════════════════════════════════════');
  console.log(`  LEAD HUNT RESULTS: ${opts.trade} — ${opts.suburb}, ${opts.state}`);
  console.log('══════════════════════════════════════════════════════════════\n');

  console.log(`  📊 Summary:`);
  console.log(`     Total websites scraped:  ${successful.length}`);
  console.log(`     🔴 High priority:       ${highPriority.length}`);
  console.log(`     🟡 Medium priority:     ${medPriority.length}`);
  console.log(`     ⚪ Low priority:        ${lowPriority.length}`);
  if (ghlExisting.length > 0) {
    console.log(`     ⛔ Already uses GHL:     ${ghlExisting.length} (skip these)`);
  }
  console.log('');

  // Print high priority leads
  if (highPriority.length > 0) {
    console.log('  ── HIGH PRIORITY LEADS ──────────────────────────────────');
    for (const lead of highPriority) {
      const ghlFlag = lead.techStack.some(t => t.includes('GHL')) ? ' ⛔' : '';
      console.log(`\n  📌 ${lead.title}${ghlFlag}`);
      console.log(`     URL:    ${lead.url}`);
      if (lead.phones.length) console.log(`     Phone:  ${lead.phones.join(', ')}`);
      if (lead.emails.length) console.log(`     Email:  ${lead.emails.join(', ')}`);
      if (lead.services.length) console.log(`     Services: ${lead.services.slice(0, 3).join(', ')}${lead.services.length > 3 ? '...' : ''}`);
      console.log(`     Tech:   ${lead.techStack.join(', ')}`);
      console.log(`     Score:  ${lead.quality.percentage}% — ${lead.quality.factors.join(', ')}`);
    }
    console.log('');
  }

  // Print medium priority
  if (medPriority.length > 0) {
    console.log('  ── MEDIUM PRIORITY ──────────────────────────────────────');
    for (const lead of medPriority) {
      const ghlFlag = lead.techStack.some(t => t.includes('GHL')) ? ' ⛔' : '';
      console.log(`\n  📋 ${lead.title}${ghlFlag}`);
      console.log(`     URL:    ${lead.url}`);
      if (lead.phones.length) console.log(`     Phone:  ${lead.phones.join(', ')}`);
      console.log(`     Tech:   ${lead.techStack.join(', ')}`);
      console.log(`     Score:  ${lead.quality.percentage}% — Missing: ${lead.quality.factors.filter(f => !f.startsWith('Has') && !f.startsWith('Uses') && !f.startsWith('Mobile') && !f.startsWith('Modern')).join(', ') || 'basic features'}`);
    }
    console.log('');
  }

  // Print low priority
  if (lowPriority.length > 0) {
    console.log('  ── LOW PRIORITY (poor web presence) ─────────────────────');
    for (const lead of lowPriority) {
      console.log(`  ⚪ ${lead.title} — ${lead.url} (${lead.quality.percentage}%)`);
    }
    console.log('');
  }

  // Print failed scrapes
  const failed = profiledLeads.filter(l => !l.scrapeSuccess);
  if (failed.length > 0) {
    console.log('  ── FAILED TO SCRAPE ─────────────────────────────────────');
    for (const lead of failed) {
      console.log(`  ❌ ${lead.host} — ${lead.error}`);
    }
    console.log('');
  }

  console.log('══════════════════════════════════════════════════════════════\n');
}

// ─── Entry Point ─────────────────────────────────────────────────────────────

const opts = parseArgs();

async function main() {
  console.log(`
╔══════════════════════════════════════════╗
║       PRYSMN LEAD HUNTER v1.0            ║
║       Built for trades outreach          ║
╚══════════════════════════════════════════╝`);

  let zai;
  try {
    zai = await ZAI.create();
  } catch (err) {
    console.error('ERROR: Could not initialize ZAI SDK:', err.message);
    process.exit(1);
  }

  // Step 1: Search
  const searchResults = await searchBusinesses(zai, opts);

  // Step 2: Filter
  const { directories, stores, businesses } = filterAndRankLeads(searchResults, opts.trade);

  // Step 3: Save raw search results
  const report = {
    query: `${opts.trade} ${opts.suburb} ${opts.state}`,
    searchDate: new Date().toISOString(),
    totalSearchResults: searchResults.length,
    directoryCount: directories.length,
    supplyStoreCount: stores.length,
    businessWebsiteCount: businesses.length,
    directories: directories.map(d => ({ name: d.name, url: d.url, snippet: d.snippet })),
    leads: [],
  };

  if (opts.noScrape) {
    console.log('   ⏭️  --no-scrape flag set, skipping website scraping.\n');
    report.leads = businesses.map(b => ({
      name: b.name,
      url: b.url,
      snippet: b.snippet,
      host: b.host,
    }));
  } else {
    // Step 4: Scrape and profile
    const toScrape = businesses.slice(0, opts.scrapeLimit);
    console.log(`   🎯 Scraping top ${toScrape.length} business websites...\n`);

    for (let i = 0; i < toScrape.length; i++) {
      const profiled = await scrapeAndProfile(zai, toScrape[i], opts.trade);
      report.leads.push(profiled);

      // Rate limit: wait between requests
      if (i < toScrape.length - 1) {
        await sleep(opts.minDelay);
      }
    }
  }

  // Step 5: Sort leads by quality score
  report.leads.sort((a, b) => {
    if (!a.scrapeSuccess && !b.scrapeSuccess) return 0;
    if (!a.scrapeSuccess) return 1;
    if (!b.scrapeSuccess) return -1;
    return (b.quality?.percentage || 0) - (a.quality?.percentage || 0);
  });

  // Step 6: Output
  printSummary(report.leads, opts);

  // Step 7: Save JSON report
  try {
    const fs = await import('fs');
    fs.writeFileSync(opts.output, JSON.stringify(report, null, 2));
    console.log(`  💾 Report saved to: ${opts.output}\n`);
  } catch (err) {
    console.error(`  ⚠️  Could not save report: ${err.message}`);
  }
}

main().catch(err => {
  console.error('FATAL:', err);
  process.exit(1);
});
