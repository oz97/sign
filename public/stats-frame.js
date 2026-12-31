'use strict';
// Runs only inside the hidden frame that stats.js opens, on stats.easysignlink.com. This is the one place where Google's code runs.
(function () {
  if (parent === self) return;
  let job;
  try { job = JSON.parse(name); } catch (e) { return; }
  if (!job) return;
  if (job.off) {      // the visitor changed their mind: the cookies go
    for (const c of document.cookie.split('; ')) {
      const k = c.split('=')[0];
      if (/^_g/.test(k)) for (const d of ['', '; Domain=' + location.hostname, '; Domain=' + location.hostname.replace(/^[^.]+\./, '')]) document.cookie = k + '=; Max-Age=0; Path=/; Secure' + d;
    }
    return;
  }
  if (!/^G-[A-Z0-9]{4,}$/.test(job.id)) return;
  window.dataLayer = window.dataLayer || [];
  function gtag() { dataLayer.push(arguments); }
  gtag('consent', 'default', { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied', analytics_storage: 'granted' });
  // Set before 'js': on 'js' Google's script starts measuring by itself, and ignores a config that comes later.
  const how = {
    page_location: job.page, page_title: job.title, page_referrer: job.ref,
    allow_google_signals: false, allow_ad_personalization_signals: false,
    cookie_domain: 'none',               // kept for this address only, so they are never sent along with documents
    cookie_expires: 365 * 24 * 3600, cookie_flags: 'SameSite=Lax;Secure',
  };
  gtag('set', how);
  gtag('js', new Date());
  gtag('config', job.id, how);
  const s = document.createElement('script');
  s.async = true; s.src = 'https://www.googletagmanager.com/gtag/js?id=' + job.id;
  document.head.append(s);
})();
