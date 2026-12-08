'use strict';
// ─── Refund messages ───
// After cancel_bingo_game() refunds a game (no winner, or an unfinished game closed by the clean-up),
// every refunded player gets ONE Telegram message with the details, in their own language (users.language:
// en / am / om / ti / so / aa; anything else = English, the bot's default).
// Everything here is best-effort: it runs after the refund is committed, never throws, and a failed send
// is only logged. Telegram IDs 1-300 are the stress-test bot accounts and are never messaged.

const TEST_TELEGRAM_ID_MAX=300;

function isTestAccount(telegramId){
  const n=Number(telegramId);
  return !Number.isFinite(n)||n<=TEST_TELEGRAM_ID_MAX;
}

function fmt(v){
  const n=Number(v);
  if(!Number.isFinite(n)) return '0';
  return n.toFixed(2).replace(/\.00$/,'');
}

const TEXT={
  en:{
    title:'↩️ Refund: your game was cancelled',
    reason:{
      no_winner:'Nobody won this round, so every stake was given back.',
      other:'The game stopped before it could finish, so every stake was given back.'
    },
    game:'Game',stake:'Stake',cartelas:'Cartelas',refunded:'Refunded',
    cartelaWord:n=>n===1?'cartela':'cartelas',
    wallets:{main:'💰 Main wallet',play:'🎮 Play wallet',bonus:'🎁 Bonus wallet'},
    footer:'The money is already back in your wallet. Good luck in the next game! 🎱'
  },
  am:{
    title:'↩️ ተመላሽ ገንዘብ፦ ጨዋታዎ ተሰርዟል',
    reason:{
      no_winner:'በዚህ ዙር አሸናፊ ስላልነበረ የሁሉም ተጫዋቾች ውርርድ ተመልሷል።',
      other:'ጨዋታው ሳይጠናቀቅ ስለቆመ የሁሉም ተጫዋቾች ውርርድ ተመልሷል።'
    },
    game:'ጨዋታ',stake:'የውርርድ መጠን',cartelas:'ካርቴላዎች',refunded:'የተመለሰ',
    cartelaWord:()=>'ካርቴላ',
    wallets:{main:'💰 ዋና ሂሳብ',play:'🎮 መጫወቻ ሂሳብ',bonus:'🎁 ቦነስ ሂሳብ'},
    footer:'ገንዘቡ ወደ ሂሳብዎ ተመልሷል። በሚቀጥለው ጨዋታ መልካም ዕድል! 🎱'
  },
  om:{
    title:'↩️ Maallaqa deebi\'e: taphni keessan haqameera',
    reason:{
      no_winner:'Marsaa kana keessatti namni mo\'e hin jiru, kanaaf qabsiisni hundi deebi\'eera.',
      other:'Taphni osoo hin xumuramin dhaabateera, kanaaf qabsiisni hundi deebi\'eera.'
    },
    game:'Tapha',stake:'Qabsiisa',cartelas:'Kaartellaawwan',refunded:'Kan deebi\'e',
    cartelaWord:()=>'kaartellaa',
    wallets:{main:'💰 Herrega Guddaa',play:'🎮 Herrega Taphaa',bonus:'🎁 Herrega Boonasii'},
    footer:'Maallaqni herrega keessanitti deebi\'eera. Tapha itti aanu irratti carraa gaarii! 🎱'
  },
  ti:{
    title:'↩️ ተመላሲ ገንዘብ: ጸወታኹም ተሰሪዙ',
    reason:{
      no_winner:'ኣብዚ ዙርያ ዝተዓወተ ስለዘይነበረ፡ ናይ ኩሎም ተጻወትቲ ውርርድ ተመሊሱ።',
      other:'እቲ ጸወታ ከይተዛዘመ ስለዝቖመ፡ ናይ ኩሎም ተጻወትቲ ውርርድ ተመሊሱ።'
    },
    game:'ጸወታ',stake:'መጠን ውርርድ',cartelas:'ካርቴላታት',refunded:'ዝተመልሰ',
    cartelaWord:()=>'ካርቴላ',
    wallets:{main:'💰 ቀንዲ ሕሳብ',play:'🎮 ናይ ጸወታ ሕሳብ',bonus:'🎁 ናይ ቦነስ ሕሳብ'},
    footer:'እቲ ገንዘብ ናብ ሕሳብኩም ተመሊሱ ኣሎ። ኣብ ዝቕጽል ጸወታ ጽቡቕ ዕድል! 🎱'
  },
  so:{
    title:'↩️ Lacag celin: ciyaartaada waa la joojiyay',
    reason:{
      no_winner:'Wareegan qofna kuma guulaysan, sidaas darteed sharad kasta waa la celiyay.',
      other:'Ciyaartu way istaagtay intaanay dhammaan, sidaas darteed sharad kasta waa la celiyay.'
    },
    game:'Ciyaar',stake:'Sharad',cartelas:'Kartellooyin',refunded:'La celiyay',
    cartelaWord:n=>n===1?'kartello':'kartellooyin',
    wallets:{main:'💰 Jeebka Weyn',play:'🎮 Jeebka Ciyaarta',bonus:'🎁 Jeebka Gunnada'},
    footer:'Lacagtu horeba jeebkaaga ayay ku soo noqotay. Nasiib wanaagsan ciyaarta xigta! 🎱'
  },
  aa:{
    title:'↩️ Lacag gacisime: ku digir bayisime',
    reason:{
      no_winner:'A gambo inki num mayaysewe, tohih inkih stake gacisime.',
      other:'Digir dumaa sinam ma gaddaysiinnim, tohih inkih stake gacisime.'
    },
    game:'Digir',stake:'Stake',cartelas:'Kartellaa',refunded:'Gacisime',
    cartelaWord:()=>'kartellaa',
    wallets:{main:'💰 Gita Wallet',play:'🎮 Digir Wallet',bonus:'🎁 Boonas Wallet'},
    footer:'Lacag ku wallet ad gacisime. Tan digir le meqe nasiib! 🎱'
  }
};

// row: one row of db.getGameRefundNotices(); reason: the cancel reason ('no_winner', 'stale_game', ...)
function buildRefundMessage(row,reason){
  const t=(row&&TEXT[row.language])||TEXT.en;   // English is the default
  const cards=Number(row.cards)||0;
  const ids=Array.isArray(row.card_ids)?row.card_ids.filter(x=>x!=null):[];
  const lines=[
    t.title,
    '',
    reason==='no_winner'?t.reason.no_winner:t.reason.other,
    '',
    `🎮 ${t.game}: ${row.game_code||'-'}`,
    `💵 ${t.stake}: ${fmt(row.stake_amount)} ETB × ${cards} ${t.cartelaWord(cards)}`
  ];
  if(ids.length) lines.push(`🎫 ${t.cartelas}: ${ids.map(id=>'#'+id).join(', ')}`);
  lines.push(`✅ ${t.refunded}: ${fmt(row.refunded_total)} ETB`);
  for(const w of ['play','main','bonus']){
    if(Number(row[w])>0) lines.push(`   ${t.wallets[w]}: ${fmt(row[w])} ETB`);
  }
  lines.push('',t.footer);
  return lines.join('\n');
}

// Send the refund message to every refunded player of one game. Returns {sent, skipped, failed}.
// db: needs getGameRefundNotices(gameId); send(chatId,text) must resolve true/false (or undefined = sent).
async function notifyGameRefund({db,send,gameId,reason,concurrency=5,log=console}){
  const out={sent:0,skipped:0,failed:0};
  try{
    if(!db||typeof db.getGameRefundNotices!=='function'||typeof send!=='function'||!gameId) return out;
    const rows=await db.getGameRefundNotices(gameId);
    const todo=[];
    for(const r of rows||[]){
      if(!r||!r.telegram_id||isTestAccount(r.telegram_id)){ out.skipped++; continue; }
      todo.push(r);
    }
    let i=0;
    const worker=async()=>{
      while(i<todo.length){
        const r=todo[i++];
        try{
          const ok=await send(r.telegram_id,buildRefundMessage(r,reason));
          if(ok===false) out.failed++; else out.sent++;
        }catch(e){ out.failed++; log.warn(`Refund message to ${r.telegram_id} failed:`,e&&e.message); }
      }
    };
    await Promise.all(Array.from({length:Math.max(1,Math.min(concurrency,todo.length))},worker));
  }catch(e){
    log.error(`Refund messages for game ${gameId} failed:`,e&&e.message);
  }
  return out;
}

module.exports={buildRefundMessage,notifyGameRefund,isTestAccount,TEST_TELEGRAM_ID_MAX};
