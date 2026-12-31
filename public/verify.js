'use strict';

/* The page that checks a signed document. The file is read here, in the browser, and the page's
   security policy does not let it send anything. See seal.js for what is checked. */
(() => {
  const $ = id => document.getElementById(id), en = document.documentElement.lang === 'en', t = (he, english) => (en ? english : he);
  const MAX = 60 * 1024 * 1024;
  let turn = 0;

  const TEXT = {
    same: [t('המסמך לא השתנה מאז שנחתם כאן', 'This document has not changed since it was signed here'),
      t('החותם הדיגיטלי של האתר תקין ומתאים בדיוק לקובץ הזה.', 'The site’s digital seal is valid and matches this file exactly.')],
    changed: [t('הקובץ השתנה אחרי החתימה', 'This file was changed after signing'),
      t('יש בקובץ חותם של האתר, אבל הוא לא מתאים לתוכן. ייתכן שמישהו ערך את המסמך, וייתכן שהוא רק נשמר מחדש בתוכנה אחרת. אי אפשר לדעת מה השתנה, ולכן כדאי לבקש את הקובץ המקורי שהורד מהאתר.', 'The file has the site’s seal, but the seal does not match the content. Someone may have edited the document, or it may only have been saved again in another program. There is no way to tell what changed, so ask for the file as it was downloaded from the site.')],
    none: [t('אין בקובץ חותם של האתר', 'This file does not have the site’s seal'),
      t('לכן אי אפשר לדעת אם הוא השתנה. כך זה כשהמסמך לא נחתם דרך קישור מהאתר, כשנחתם לפני שהוספנו אישורי חתימה, או כשהקובץ נשמר מחדש, הודפס או נערך אחרי החתימה. אם בעמוד האחרון יש אישור חתימה ובכל זאת אין חותם, אין להסתמך על האישור.', 'So there is no way to tell whether it changed. This happens when the document was not signed through a link from this site, was signed before certificates were added, or was saved again, printed or edited after signing. If the last page is a signature certificate and there is still no seal, do not rely on the certificate.')],
    notPdf: [t('זה לא קובץ PDF', 'This is not a PDF file'), t('צריך לבחור את קובץ ה-PDF החתום שהורד מהאתר.', 'Choose the signed PDF file that was downloaded from the site.')],
    tooBig: [t('הקובץ גדול מדי', 'The file is too large'), t('מסמכים שנחתמו באתר קטנים בהרבה.', 'Documents signed on this site are much smaller.')],
    failed: [t('לא הצלחתי לקרוא את הקובץ', 'The file could not be read'), t('מנסים לבחור אותו שוב. אם זה חוזר, כדאי לנסות בדפדפן אחר.', 'Try choosing it again. If this keeps happening, try another browser.')],
  };

  function show(state, name, facts) {
    const box = $('result'), list = $('facts');
    box.dataset.state = state;
    $('resultTitle').textContent = TEXT[state][0];
    $('resultText').textContent = TEXT[state][1];
    const people = facts && Array.isArray(facts.p) ? facts.p : null, copy = facts && Array.isArray(facts.w) ? facts.w : null;
    if (copy) {
      // The copy one of several signers keeps. It must not pass for the document everyone signed.
      $('resultTitle').textContent = t('עותק של חתימה ', 'A copy with signature ') + copy[0] + t(' מתוך ', ' of ') + copy[1] + t(', לא השתנה מאז שנחתם', ', not changed since it was signed');
      $('resultText').textContent += t(' זה העותק שנשמר אצל אחד מכמה אנשים שהתבקשו לחתום, ויש בו רק חתימה אחת. החתימות של כולם נמצאות במסמך המלא, אצל השולח.', ' This is the copy kept by one of several people asked to sign, and it has only one signature. The signatures of everyone are in the full document, which the sender has.');
    }
    if (people) $('resultText').textContent += t(' חתמו עליו ', ' It was signed by ') + people.length + t(' אנשים, והחתימות חוברו לקובץ אחד במכשיר של השולח. החותם מראה שהקובץ לא השתנה מאז החיבור.', ' people, and the signatures were put into one file on the sender’s device. The seal shows that the file has not changed since then.');
    $('resultFile').textContent = name;
    list.textContent = '';
    if (facts) {
      const rows = [...(people ? [...people.map((one, i) => [t('חתימה ', 'Signature ') + (i + 1), Seal.when(one[1], en)]), [t('החתימות חוברו', 'Put together'), Seal.when(facts.s, en)]]
        : [[t('נחתם', 'Signed'), Seal.when(facts.s, en)], [t('נפתח לראשונה', 'First opened'), facts.o ? Seal.when(facts.o, en) : '']]),
        [t('הקישור נוצר', 'Link created'), Seal.when(facts.c, en)], [t('מספר האישור', 'Certificate number'), facts.n]];
      for (const [label, value] of rows) {
        if (!value) continue;
        const dt = document.createElement('dt'), dd = document.createElement('dd'), text = document.createElement('bdi');
        dt.textContent = label; text.textContent = value; dd.append(text);
        list.append(dt, dd);
      }
    }
    list.hidden = $('compare').hidden = !facts;
    box.hidden = false;
    box.focus({ preventScroll: true });
    // The answer itself comes first, just below the header, which can take two rows on a narrow screen.
    const header = document.querySelector('header.top').getBoundingClientRect();
    window.scrollTo(0, window.scrollY + box.getBoundingClientRect().top - header.height - 14);
  }

  async function checkFile(file) {
    if (!file) return;
    const mine = ++turn;
    $('pick').disabled = true;
    try {
      if (file.size > MAX) { show('tooBig', file.name); return; }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!String.fromCharCode(...bytes.subarray(0, 1024)).includes('%PDF-')) { show('notPdf', file.name); return; }
      const found = await Seal.check(bytes);
      if (mine === turn) show(found.state, file.name, found.facts);
    } catch (e) {
      console.error(e);
      if (mine === turn) show('failed', file.name);
    } finally {
      $('pick').disabled = false;
      $('file').value = '';
    }
  }

  $('pick').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', e => checkFile(e.target.files[0]));
  const drop = $('drop');
  document.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) drop.classList.remove('over'); });
  document.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); checkFile(e.dataTransfer.files[0]); });
})();
