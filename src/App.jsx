import { useState, useEffect, Component } from "react";
import { supabase } from "./supabaseClient.js";

const STATE_ROW_ID = 1;

// Sessão de admin: o PIN fica guardado só neste dispositivo e é reenviado em cada gravação,
// onde a base de dados o verifica (ver supabase/admin_roles.sql).
const ADMIN_STORAGE_KEY = "ft_admin_session";

function readStoredAdmin() {
  try {
    const v = JSON.parse(window.localStorage.getItem(ADMIN_STORAGE_KEY) || "null");
    return v && v.playerId && v.pin ? v : null;
  } catch (e) {
    return null;
  }
}

function writeStoredAdmin(value) {
  try {
    if (value) window.localStorage.setItem(ADMIN_STORAGE_KEY, JSON.stringify(value));
    else window.localStorage.removeItem(ADMIN_STORAGE_KEY);
  } catch (e) {
    // sem localStorage (ex: modo privado): a sessão dura só até recarregar a página
  }
}

const AUTH_ERROR_TEXT = {
  invalid: "PIN incorreto.",
  locked: "Demasiadas tentativas. Tenta novamente daqui a 5 minutos.",
  forbidden: "Só o admin principal pode fazer isto.",
  bad_pin: "O PIN tem de ter exatamente 4 dígitos.",
  unknown_player: "Jogador não encontrado.",
  cannot_remove_master: "O admin principal não pode ser removido.",
  bad_data: "Dados inválidos.",
};
const authErrorText = (reason) => AUTH_ERROR_TEXT[reason] || "Não foi possível concluir a ação. Tenta novamente.";

const VOTE_ERROR_TEXT = {
  closed: "A votação deste jogo já fechou.",
  already_voted: "Este jogador já votou.",
  not_allowed: "Este jogador não pode votar neste jogo.",
  bad_vote: "Voto inválido.",
  not_found: "Jogo não encontrado.",
};

const ROLE_LABEL = { master: "Admin principal", admin: "Admin" };

// Sem isto, qualquer erro de render (nesta app ou no runtime à volta dela)
// desmonta a árvore toda e deixa o ecrã em branco, sem hipótese de recuperar
// sem dar refresh manual. Isto mostra um aviso com botão de recarregar em vez
// de ecrã branco, e regista o erro na consola para conseguirmos perceber a causa.
class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error, info) {
    console.error("f-tracker: erro capturado pelo ErrorBoundary", error, info);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="app">
          <style>{styles}</style>
          <div className="loadingScreen">
            Ocorreu um erro inesperado.
            <div style={{ marginTop: "1rem" }}>
              <button className="btn btnPrimary" onClick={() => window.location.reload()}>
                Recarregar
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const DEFAULT_CONFIG = {
  weights: { win: 3, draw: 1, loss: 2, goal: 0.5, assist: 0.3, mvp: 2, conceded: 2 },
  // Precisa de mais jogos para atingir confiança total — evita que 1-2 jogos
  // bons (ou maus) disparem logo alguém para o topo/fundo da tabela.
  confidenceGames: 7,
};

// Preenche pesos em falta (ex: configs gravadas antes de existir o peso
// "conceded") com o valor por omissão, sem apagar o que o utilizador já afinou.
function normalizeConfig(rawConfig) {
  return {
    ...DEFAULT_CONFIG,
    ...(rawConfig || {}),
    weights: { ...DEFAULT_CONFIG.weights, ...((rawConfig && rawConfig.weights) || {}) },
  };
}

// Duas formas de tornar o Ranking usável em ecrãs pequenos, à escolha:
// "frozen" fixa as colunas #/foto/jogador à esquerda enquanto deslizas para
// ver o resto (J, V, E, D, Score...); "cards" troca a tabela por um cartão
// empilhado por jogador (sem scroll horizontal nenhum). Muda este valor e
// recarrega a página para experimentar o outro.
const RANKING_MOBILE_LAYOUT = "cards"; // "frozen" | "cards"

// Nos cartões do Ranking, mostra o nome do emblema ao lado do emoji (true)
// ou só o emoji (false). Ver LEIA-ME-EMBLEMAS.txt.
const SHOW_BADGE_NAME_ON_CARD = false;

// Inputs com estado local: enquanto escreves, só o próprio campo re-renderiza
// (rápido). O valor só é gravado na app (e na rede) quando sais do campo —
// evita gravar e recalcular tudo a cada tecla, que estava a causar lentidão
// e saltos de scroll no telemóvel.
function LocalTextInput({ value, onCommit, ...rest }) {
  const [local, setLocal] = useState(value);
  useEffect(() => {
    setLocal(value);
  }, [value]);
  return (
    <input
      {...rest}
      value={local}
      onChange={(e) => setLocal(e.target.value)}
      onBlur={() => {
        if (local !== value) onCommit(local);
      }}
    />
  );
}

function LocalNumberInput({ value, onCommit, ...rest }) {
  const [local, setLocal] = useState(String(value ?? 0));
  useEffect(() => {
    setLocal(String(value ?? 0));
  }, [value]);
  return (
    <input
      {...rest}
      type="number"
      value={local}
      onChange={(e) => setLocal(e.target.value)}
      onBlur={() => {
        const n = Number(local) || 0;
        setLocal(String(n));
        if (n !== value) onCommit(n);
      }}
    />
  );
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Lê o ficheiro escolhido, recorta ao centro para um quadrado e compacta para
// JPEG pequeno — assim a foto fica com qualidade aceitável sem engordar o
// blob JSON que é gravado (e sincronizado em tempo real) no Supabase.
function resizeImageToDataURL(file, size = 240, quality = 0.72) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("imagem inválida"));
      img.onload = () => {
        const srcSize = Math.min(img.width, img.height);
        const sx = (img.width - srcSize) / 2;
        const sy = (img.height - srcSize) / 2;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, size, size);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// Ícone genérico (silhueta) quando o jogador ainda não tem foto.
function PlayerAvatar({ photo, size = 32, alt = "", className = "" }) {
  return (
    <span className={"avatar " + className} style={{ width: size, height: size }}>
      {photo ? (
        <img src={photo} alt={alt} />
      ) : (
        <svg viewBox="0 0 24 24" width={Math.round(size * 0.58)} height={Math.round(size * 0.58)} fill="currentColor">
          <path d="M12 12a5 5 0 1 0 0-10 5 5 0 0 0 0 10Zm0 2c-4.42 0-8 2.24-8 5v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2c0-2.76-3.58-5-8-5Z" />
        </svg>
      )}
    </span>
  );
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// Prefixos trocistas para os avisos de resultado — picardia pedida pelo utilizador.
const FUNNY_WARNING_PREFIXES = [
  "És um nabo, ",
  "Seu burro, ",
  "Ó badocha, ",
  "Trapalhão, ",
  "Ó cromo, ",
  "Macacos me mordam, ",
];

function funnyWarning(message) {
  const prefix = FUNNY_WARNING_PREFIXES[Math.floor(Math.random() * FUNNY_WARNING_PREFIXES.length)];
  return prefix + message.charAt(0).toLowerCase() + message.slice(1);
}

function formatDatePT(iso) {
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

function emptyGame(count) {
  const date = todayISO();
  return {
    id: uid(),
    label: formatDatePT(date),
    date,
    status: "setup", // setup -> equipas -> jogo -> votacao -> finalizado
    convocados: [],
    teamA: [],
    teamB: [],
    score: { a: 0, b: 0 },
    stats: {},
    mvpVotes: [], // { voterId, votedForId }
    votingDeadline: null,
    spectators: [], // player ids: registered players who didn't play but can vote for MVP
  };
}

function gameResult(game) {
  const a = Number(game.score.a) || 0;
  const b = Number(game.score.b) || 0;
  return a === b ? "draw" : a > b ? "A" : "B";
}

function wasOnWinningTeam(playerId, game) {
  const result = gameResult(game);
  if (result === "draw") return false;
  return result === "A" ? game.teamA.includes(playerId) : game.teamB.includes(playerId);
}

// Conta os votos de MVP e desempata pela ordem: 1) quem ganhou o jogo,
// 2) quem marcou mais golos, 3) quem assistiu mais. Se mesmo assim continuar
// empatado, o MVP fica partilhado entre os empatados.
function computeMvpWinners(game) {
  const tally = {};
  game.mvpVotes.forEach((v) => {
    tally[v.votedForId] = (tally[v.votedForId] || 0) + 1;
  });
  const counts = Object.values(tally);
  if (!counts.length) return [];
  const maxVotes = Math.max(...counts);
  if (maxVotes === 0) return [];
  let candidates = Object.keys(tally).filter((id) => tally[id] === maxVotes);

  if (candidates.length > 1) {
    const won = candidates.filter((pid) => wasOnWinningTeam(pid, game));
    if (won.length > 0 && won.length < candidates.length) candidates = won;
  }
  if (candidates.length > 1) {
    const goalsOf = (pid) => Number((game.stats[pid] && game.stats[pid].goals) || 0);
    const maxG = Math.max(...candidates.map(goalsOf));
    const top = candidates.filter((pid) => goalsOf(pid) === maxG);
    if (top.length < candidates.length) candidates = top;
  }
  if (candidates.length > 1) {
    const assistsOf = (pid) => Number((game.stats[pid] && game.stats[pid].assists) || 0);
    const maxAst = Math.max(...candidates.map(assistsOf));
    const top = candidates.filter((pid) => assistsOf(pid) === maxAst);
    if (top.length < candidates.length) candidates = top;
  }
  return candidates;
}

function formatRemaining(deadlineISO) {
  if (!deadlineISO) return "";
  const diff = new Date(deadlineISO).getTime() - Date.now();
  if (diff <= 0) return "encerrada";
  const hours = Math.floor(diff / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  if (hours >= 1) return `${hours}h ${mins}m restantes`;
  return `${mins}m restantes`;
}

function formatDateTimePT(iso) {
  const d = new Date(iso);
  return d.toLocaleString("pt-PT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

// Quantos golos/assistências num só jogo já valem a pontuação máxima dessa
// componente (curva de retornos decrescentes, satura em vez de crescer sem fim).
const GOAL_SATURATION = 5;
const ASSIST_SATURATION = 5;
// A partir desta diferença de golos, a vitória/derrota conta a 100%; abaixo
// disso aproxima-se de um empate (não linearmente, ver diffFactor abaixo).
const GOAL_DIFF_SATURATION = 5;
// O corretor de golos/assistências/MVP nunca pode valer mais do que esta
// fração do peso médio de vitória/derrota — garante que o resultado do jogo
// continua a ser sempre o fator principal, e golos/assists/MVP só ajustam.
const STAT_CORRECTION_CAP = 0.4;
// Controla a dificuldade de chegar a 0 ou 10: só desempenhos muito acima/
// abaixo da média do GRUPO é que se aproximam dos extremos (ver sigmoide mais abaixo).
// Assimétrico de propósito: quem está acima da média separa-se mais depressa
// (um "crack" não deve empurrar os outros bons jogadores para perto da média
// só por ser ainda melhor); abaixo da média mantém-se a curva mais suave.
const RATING_CURVE_STEEPNESS_BELOW_AVG = 0.55;
const RATING_CURVE_STEEPNESS_ABOVE_AVG = 0.9;

// Guarda-redes quase não marcam/assistem, por isso cada golo/assistência seu
// vale bem mais do que o de um jogador de linha.
const GK_STAT_MULTIPLIER = 3;
// Para guarda-redes, golos sofridos/MVP pesam quase tanto como vitória/derrota
// (em vez do corretor limitado a 40% usado para jogadores de linha).
const GK_STAT_CORRECTION_CAP = 1;
// Golos sofridos a partir dos quais já não há mais penalização a somar.
const CONCEDED_SATURATION = 5;

// Contributo de UM jogo, COM SINAL (positivo ajuda, negativo prejudica) — já
// não é 0-10, é só o valor bruto antes de comparar o jogador com o resto do
// grupo (ver computeRanking). Vitória/derrota mandam, pesadas pela diferença
// de golos; golos/assistências/MVP são só um corretor por cima, nunca
// descontam por um jogador não ter pontuado (nem todos marcam golos).
function perGameSignal(w, resultKind, goals, assists, mvpVoteShare, goalDiff, isGK, conceded) {
  const diffFactor = Math.min(1, Math.sqrt((goalDiff || 0) / GOAL_DIFF_SATURATION));
  const resultSignal =
    resultKind === "win" ? w.win * diffFactor : resultKind === "loss" ? -w.loss * diffFactor : w.draw;

  const goalScore01 = Math.min(1, Math.sqrt(goals / GOAL_SATURATION));
  const assistScore01 = Math.min(1, Math.sqrt(assists / ASSIST_SATURATION));
  const resultMagnitude = (w.win + w.loss) / 2 || 1;

  if (isGK) {
    // Sofrer poucos golos conta bastante (baliza a zeros bem premiada), mas
    // sofrer muitos não pune tanto — raramente é só culpa do guarda-redes.
    const concededGoodness = Math.max(0, 1 - (conceded || 0) / CONCEDED_SATURATION);
    const concededScore01 = Math.sqrt(concededGoodness);
    const goalW = w.goal * GK_STAT_MULTIPLIER;
    const assistW = w.assist * GK_STAT_MULTIPLIER;
    const statWeightSum = goalW + assistW + w.mvp + w.conceded;
    const statShare =
      statWeightSum > 0
        ? (goalW * goalScore01 + assistW * assistScore01 + w.mvp * mvpVoteShare + w.conceded * concededScore01) /
          statWeightSum
        : 0;
    const statBonus = statShare * GK_STAT_CORRECTION_CAP * resultMagnitude;
    return resultSignal + statBonus;
  }

  const statWeightSum = w.goal + w.assist + w.mvp;
  const statShare =
    statWeightSum > 0
      ? (w.goal * goalScore01 + w.assist * assistScore01 + w.mvp * mvpVoteShare) / statWeightSum
      : 0;
  const statBonus = statShare * STAT_CORRECTION_CAP * resultMagnitude;

  return resultSignal + statBonus;
}

const FORM_LENGTH = 5;

function computeRanking(players, games, config) {
  const w = config.weights;
  const DECAY = 0.85; // cada jogo mais antigo pesa 85% do seguinte
  const map = {};
  const playerById = {};
  players.forEach((p) => {
    playerById[p.id] = p;
  });
  players.forEach((p) => {
    map[p.id] = {
      id: p.id,
      games: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      goalDiff: 0,
      goals: 0,
      assists: 0,
      mvps: 0,
      form: [], // resultados em ordem cronológica; no fim fica só os 5 últimos, mais recente primeiro
      perGame: [],
      raw: 0,
      norm: 0,
    };
  });
  const finished = games
    .filter((g) => g.status === "finalizado")
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  finished.forEach((g) => {
    const result = gameResult(g);
    const mvpWinners = computeMvpWinners(g);
    const mvpTally = {};
    g.mvpVotes.forEach((v) => {
      mvpTally[v.votedForId] = (mvpTally[v.votedForId] || 0) + 1;
    });
    const totalMvpVotes = g.mvpVotes.length;

    g.convocados.forEach((pid) => {
      if (!map[pid]) return;
      const m = map[pid];
      m.games += 1;
      const inA = g.teamA.includes(pid);
      const inB = g.teamB.includes(pid);
      let resultKind = null;
      if (result === "draw") {
        m.draws += 1;
        resultKind = "draw";
      } else if ((result === "A" && inA) || (result === "B" && inB)) {
        m.wins += 1;
        resultKind = "win";
      } else if (inA || inB) {
        m.losses += 1;
        resultKind = "loss";
      }
      if (resultKind) m.form.push({ gameId: g.id, date: g.date, label: g.label, kind: resultKind });
      const s = g.stats[pid] || { goals: 0, assists: 0 };
      const goals = Number(s.goals) || 0;
      const assists = Number(s.assists) || 0;
      const isMvp = mvpWinners.includes(pid);
      m.goals += goals;
      m.assists += assists;
      if (isMvp) m.mvps += 1;

      const mvpVoteShare = totalMvpVotes > 0 ? (mvpTally[pid] || 0) / totalMvpVotes : 0;
      const scoreA = Number(g.score.a) || 0;
      const scoreB = Number(g.score.b) || 0;
      const goalDiff = Math.abs(scoreA - scoreB);
      if (inA) m.goalDiff += scoreA - scoreB;
      else if (inB) m.goalDiff += scoreB - scoreA;
      const isGK = !!(playerById[pid] && playerById[pid].isGK);
      const conceded = inA ? scoreB : inB ? scoreA : 0;
      m.perGame.push(perGameSignal(w, resultKind, goals, assists, mvpVoteShare, goalDiff, isGK, conceded));
    });
  });

  Object.values(map).forEach((r) => {
    r.form = r.form.slice(-FORM_LENGTH).reverse();
  });

  // Suavização contínua pelo nº de jogos ("Jogos até estabilizar" em
  // Configurações): confiança = n / (n + K). Nunca chega a 100%, por isso
  // quem tem mais jogos tem sempre mais confiança no seu valor real do que
  // quem tem poucos, mesmo acima do limiar "estável".
  const confGames = Math.max(1, config.confidenceGames || 5);
  const shrinkK = confGames * 1.2;
  function gameConfidence(played) {
    return played / (played + shrinkK);
  }

  // Média ponderada por recência (jogos recentes pesam mais que os antigos).
  const withGames = Object.values(map).filter((r) => r.perGame.length > 0);
  withGames.forEach((r) => {
    const n = r.perGame.length;
    let num = 0;
    let den = 0;
    r.perGame.forEach((pts, i) => {
      const wt = Math.pow(DECAY, n - 1 - i);
      num += pts * wt;
      den += wt;
    });
    r.raw = num / den;
  });
  if (withGames.length === 0) return map;

  // Puxa o valor para a média do GRUPO (não para um número fixo), ponderada
  // por jogos — quem jogou 1 jogo não conta tanto como quem jogou 15.
  const totalPlayed = withGames.reduce((s, r) => s + r.games, 0);
  const poolMean = withGames.reduce((s, r) => s + r.raw * r.games, 0) / totalPlayed;
  withGames.forEach((r) => {
    const confidence = gameConfidence(r.games);
    r.smoothed = confidence * r.raw + (1 - confidence) * poolMean;
  });

  // Rating final = posição deste jogador face à média/dispersão do GRUPO,
  // não um valor absoluto — por isso o pior fica perto de 0, o melhor perto
  // de 10, a maioria fica no meio, e a distância exata reflete a diferença
  // real de desempenho (não só a posição/ordem no ranking).
  const groupMean = withGames.reduce((s, r) => s + r.smoothed, 0) / withGames.length;
  const variance = withGames.reduce((s, r) => s + (r.smoothed - groupMean) ** 2, 0) / withGames.length;
  const stdDev = Math.sqrt(variance);
  withGames.forEach((r) => {
    const z = stdDev > 0 ? (r.smoothed - groupMean) / stdDev : 0;
    // Sigmoide: achata perto de 0 e de 10 — esses extremos só saem com
    // desempenhos muito destacados acima/abaixo do grupo (difícil de atingir).
    const steepness = z >= 0 ? RATING_CURVE_STEEPNESS_ABOVE_AVG : RATING_CURVE_STEEPNESS_BELOW_AVG;
    r.norm = 10 / (1 + Math.exp(-steepness * z));
  });

  return map;
}

// Conversão direta do score 0-10 para uma "cotação de mercado" de 0€ a 20€
// (piada estilo Transfermarkt, mas a brincar com valores de trocos: 0 = sem
// jogos ou score muito baixo, 20€ = topo absoluto).
const MAX_MARKET_VALUE = 20;
function marketValue(norm) {
  const clamped = Math.max(0, Math.min(10, norm || 0));
  return (clamped / 10) * MAX_MARKET_VALUE;
}

function formatMarketValue(value) {
  const safe = Math.max(0, value || 0);
  return `${safe.toLocaleString("pt-PT", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
}

function formatGoalDiff(value) {
  const v = value || 0;
  return v > 0 ? `+${v}` : `${v}`;
}

function balancingScore(playerId, rankingMap) {
  const r = rankingMap[playerId];
  if (r && r.games > 0) return r.norm;
  const withGames = Object.values(rankingMap).filter((x) => x.games > 0);
  if (withGames.length === 0) return 5;
  return withGames.reduce((s, x) => s + x.norm, 0) / withGames.length;
}

// Troca pares entre as duas listas enquanto isso reduzir a diferença de soma
// entre elas — corrige os mínimos locais em que o preenchimento guloso (um
// jogador de cada vez, por ordem de score) deixa a divisão pior do que outras
// combinações possíveis com o mesmo grupo de jogadores.
function twoOptBalance(idsA, idsB, scoreFn) {
  const a = [...idsA];
  const b = [...idsB];
  let sumA = a.reduce((s, id) => s + scoreFn(id), 0);
  let sumB = b.reduce((s, id) => s + scoreFn(id), 0);

  let improved = true;
  while (improved) {
    improved = false;
    let best = null;
    for (let i = 0; i < a.length; i++) {
      for (let j = 0; j < b.length; j++) {
        const sA = scoreFn(a[i]);
        const sB = scoreFn(b[j]);
        const newSumA = sumA - sA + sB;
        const newSumB = sumB - sB + sA;
        const newDiff = Math.abs(newSumA - newSumB);
        if (!best || newDiff < best.newDiff) {
          best = { i, j, newDiff, newSumA, newSumB };
        }
      }
    }
    if (best && best.newDiff < Math.abs(sumA - sumB) - 1e-9) {
      const tmp = a[best.i];
      a[best.i] = b[best.j];
      b[best.j] = tmp;
      sumA = best.newSumA;
      sumB = best.newSumB;
      improved = true;
    }
  }
  return { a, b };
}

// Máximo de convocados por jogo — acima disto, só os mais assíduos entram
// (ver pickConvocadosWithinLimit).
const MAX_CONVOCADOS = 10;

// Com mais convocados do que o limite, mantém só os N com mais jogos
// (critério principal: assiduidade). Empates desempatam por score, depois
// golos, assistências e MVPs — por essa ordem.
function pickConvocadosWithinLimit(convocadoIds, rankingMap, limit) {
  if (convocadoIds.length <= limit) return { kept: convocadoIds, excluded: [] };
  const sorted = [...convocadoIds].sort((idA, idB) => {
    const a = rankingMap[idA] || {};
    const b = rankingMap[idB] || {};
    return (
      (b.games || 0) - (a.games || 0) ||
      (b.norm || 0) - (a.norm || 0) ||
      (b.goals || 0) - (a.goals || 0) ||
      (b.assists || 0) - (a.assists || 0) ||
      (b.mvps || 0) - (a.mvps || 0)
    );
  });
  return { kept: sorted.slice(0, limit), excluded: sorted.slice(limit) };
}

function gerarEquipas(convocadoIds, players, rankingMap) {
  const byId = Object.fromEntries(players.map((p) => [p.id, p]));
  const convocados = convocadoIds.map((id) => byId[id]).filter(Boolean);
  const scoreFn = (id) => balancingScore(id, rankingMap);

  const goleiros = [...convocados]
    .filter((p) => p.isGK)
    .sort((a, b) => scoreFn(b.id) - scoreFn(a.id));
  const linha = [...convocados]
    .filter((p) => !p.isGK)
    .sort((a, b) => scoreFn(b.id) - scoreFn(a.id));

  let gkA = [];
  let gkB = [];
  goleiros.forEach((p, i) => {
    if (i % 2 === 0) gkA.push(p.id);
    else gkB.push(p.id);
  });
  ({ a: gkA, b: gkB } = twoOptBalance(gkA, gkB, scoreFn));

  // Tamanhos-alvo por equipa (guarda-redes + jogadores de linha) para que os
  // dois lados fiquem com o mesmo número de jogadores (±1).
  const totalSize = convocados.length;
  const sizeTargetA = Math.ceil(totalSize / 2);
  const outfieldTargetA = Math.max(0, Math.min(linha.length, sizeTargetA - gkA.length));
  const outfieldTargetB = linha.length - outfieldTargetA;

  let lineA = [];
  let lineB = [];
  let sumA = gkA.reduce((s, id) => s + scoreFn(id), 0);
  let sumB = gkB.reduce((s, id) => s + scoreFn(id), 0);
  linha.forEach((p) => {
    const s = scoreFn(p.id);
    const aOpen = lineA.length < outfieldTargetA;
    const bOpen = lineB.length < outfieldTargetB;
    if (aOpen && (!bOpen || sumA <= sumB)) {
      lineA.push(p.id);
      sumA += s;
    } else {
      lineB.push(p.id);
      sumB += s;
    }
  });
  ({ a: lineA, b: lineB } = twoOptBalance(lineA, lineB, scoreFn));

  let teamA = [...gkA, ...lineA];
  let teamB = [...gkB, ...lineB];
  // Sem isto, o jogador mais bem classificado acaba sempre do lado "A"
  // (Pretos), porque o preenchimento guloso acima começa sempre por aí.
  // Baralhamos ao calhas qual dos dois lados fica com "A" para que o topo
  // do ranking não calhe sempre na mesma equipa.
  if (Math.random() < 0.5) {
    [teamA, teamB] = [teamB, teamA];
  }

  return { teamA, teamB };
}

function within(dateStr, from, to) {
  if (from && dateStr < from) return false;
  if (to && dateStr > to) return false;
  return true;
}

const MONTH_NAMES_PT = [
  "Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho",
  "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro",
];

// Datas são ISO (YYYY-MM-DD), por isso comparar como texto funciona; dia 31 serve de limite para qualquer mês.
function periodBounds(mode, year, month) {
  if (mode === "year") return { from: `${year}-01-01`, to: `${year}-12-31` };
  const mm = String(month).padStart(2, "0");
  return { from: `${year}-${mm}-01`, to: `${year}-${mm}-31` };
}

// Sem jogos anteriores ao período, o jogador parte do meio da escala (é para lá que a suavização o puxa).
const NEWCOMER_BASELINE_SCORE = 5;
const MIN_IMPROVEMENT = 0.05;

function computePeriodAwards(players, games, config, from, to) {
  const finished = games.filter((g) => g.status === "finalizado");
  const inPeriod = finished.filter((g) => within(g.date, from, to));
  const periodMap = computeRanking(players, inPeriod, config);
  const beforeMap = computeRanking(players, finished.filter((g) => g.date < from), config);
  const afterMap = computeRanking(players, finished.filter((g) => g.date <= to), config);

  const positionsOf = (map) => {
    const pos = {};
    Object.values(map)
      .filter((r) => r.games > 0)
      .sort((a, b) => b.norm - a.norm || b.games - a.games)
      .forEach((r, i) => {
        pos[r.id] = i + 1;
      });
    return pos;
  };
  const posBefore = positionsOf(beforeMap);
  const posAfter = positionsOf(afterMap);

  const rows = players
    .filter((p) => periodMap[p.id].games > 0)
    .map((p) => {
      const hadGames = beforeMap[p.id].games > 0;
      const scoreBefore = hadGames ? beforeMap[p.id].norm : null;
      const scoreAfter = afterMap[p.id].norm;
      return {
        player: p,
        goals: periodMap[p.id].goals,
        assists: periodMap[p.id].assists,
        mvps: periodMap[p.id].mvps,
        scoreBefore,
        scoreAfter,
        delta: scoreAfter - (hadGames ? scoreBefore : NEWCOMER_BASELINE_SCORE),
        posBefore: posBefore[p.id] || null,
        posAfter: posAfter[p.id] || null,
      };
    });

  const rankBy = (key, min) => {
    const sorted = rows
      .filter((r) => r[key] > min)
      .sort((a, b) => b[key] - a[key] || a.player.name.localeCompare(b.player.name));
    const winnerCount = sorted.filter((r) => Math.abs(r[key] - sorted[0][key]) < 1e-9).length;
    return { key, rows: sorted, winnerCount };
  };

  return {
    gamesCount: inPeriod.length,
    scorers: rankBy("goals", 0),
    assisters: rankBy("assists", 0),
    mvps: rankBy("mvps", 0),
    improvers: rankBy("delta", MIN_IMPROVEMENT),
  };
}

const STREAK_DEFS = [
  {
    key: "wins",
    title: "Maior sequência de vitórias",
    badge: { emoji: "🚜", name: "Prémio Hulk" },
    test: (c) => c.kind === "win",
  },
  {
    key: "scoring",
    title: "Maior sequência de jogos a marcar",
    badge: { emoji: "🎯", name: "Prémio Jackson Marinez" },
    test: (c) => c.goals > 0,
  },
  {
    key: "assisting",
    title: "Maior sequência de jogos a assistir",
    badge: { emoji: "🎩", name: "Empregado de Mesa" },
    test: (c) => c.assists > 0,
  },
  {
    key: "losses",
    title: "Maior sequência de derrotas",
    badge: { emoji: "🤕", name: "Saco do Porrada" },
    test: (c) => c.kind === "loss",
  },
  {
    key: "nothing",
    title: "Maior sequência de nada",
    badge: { emoji: "🔫", name: "Prémio James Bond" },
    detail: (n) => `0 Golos 0 Assist ${n} ${n === 1 ? "jogo" : "jogos"}`,
    test: (c) => c.goals === 0 && c.assists === 0,
  },
];

// Um emblema só é atribuído a recordes de pelo menos este tamanho.
const MIN_BADGE_STREAK = 2;

// Emblemas que cada jogador tem: sequências (só quem bateu o recorde primeiro) e All Times.
// Nos All Times há dois níveis por categoria: dourado (total) e normal (média). Quem tem os dois fica só com o dourado.
function computeBadgesByPlayer(streaks, allTime) {
  const byPlayer = {};
  const add = (p, badge) => (byPlayer[p.id] = byPlayer[p.id] || []).push(badge);
  STREAK_DEFS.forEach((d) => {
    const best = streaks[d.key].best;
    if (best.value < MIN_BADGE_STREAK || !best.badgeHolder) return;
    add(best.badgeHolder, { ...d.badge, key: d.key, value: best.value, title: d.title });
  });
  if (allTime) {
    const goldHolders = {};
    ALLTIME_DEFS.forEach((d) => {
      allTime[d.key].total.badgeWinners.forEach((r) => {
        goldHolders[`${d.key}:${r.player.id}`] = true;
        add(r.player, {
          ...d.badge,
          key: `${d.key}-total`,
          tier: "gold",
          value: d.formatTotal(r.value),
          title: `${d.title} (total)`,
        });
      });
    });
    ALLTIME_DEFS.forEach((d) => {
      // Nas presenças a média é só o total em percentagem, por isso não há emblema normal.
      if (d.ratio !== "games") return;
      allTime[d.key].average.badgeWinners.forEach((r) => {
        if (goldHolders[`${d.key}:${r.player.id}`]) return;
        add(r.player, {
          ...d.badge,
          key: `${d.key}-average`,
          tier: "average",
          value: d.formatAverage(r.value),
          title: `${d.title} (média por jogo)`,
        });
      });
    });
  }
  return byPlayer;
}

// Sequências contam só os jogos em que o jogador foi convocado (faltar a uma segunda não quebra a sequência).
function computeStreaks(players, games) {
  const finished = games
    .filter((g) => g.status === "finalizado")
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const perPlayer = {};
  players.forEach((p) => {
    perPlayer[p.id] = {};
    STREAK_DEFS.forEach((d) => {
      perPlayer[p.id][d.key] = { best: 0, current: 0, bestAt: 0 };
    });
  });

  finished.forEach((g, gameIdx) => {
    const result = gameResult(g);
    g.convocados.forEach((pid) => {
      if (!perPlayer[pid]) return;
      const inA = g.teamA.includes(pid);
      const inB = g.teamB.includes(pid);
      const won = (result === "A" && inA) || (result === "B" && inB);
      const lost = (result === "A" && inB) || (result === "B" && inA);
      const s = g.stats[pid] || {};
      const ctx = {
        kind: won ? "win" : lost ? "loss" : "other",
        goals: Number(s.goals) || 0,
        assists: Number(s.assists) || 0,
      };
      STREAK_DEFS.forEach((d) => {
        const st = perPlayer[pid][d.key];
        st.current = d.test(ctx) ? st.current + 1 : 0;
        if (st.current > st.best) {
          st.best = st.current;
          st.bestAt = gameIdx;
        }
      });
    });
  });

  const out = {};
  STREAK_DEFS.forEach((d) => {
    const pick = (field) => {
      const rows = players
        .map((p) => ({ player: p, value: perPlayer[p.id][d.key][field], at: perPlayer[p.id][d.key].bestAt }))
        .filter((r) => r.value > 0);
      const max = rows.reduce((m, r) => Math.max(m, r.value), 0);
      const holders = rows.filter((r) => r.value === max);
      // Quem chegou primeiro ao valor máximo é o dono do recorde; os que só o igualaram depois não.
      const first = holders.reduce((a, r) => (a === null || r.at < a.at ? r : a), null);
      return { value: max, holders: holders.map((r) => r.player), badgeHolder: first ? first.player : null };
    };
    out[d.key] = { best: pick("best"), current: pick("current") };
  });
  return out;
}

// Médias por jogo só contam para quem tem pelo menos este número de jogos.
const MIN_ALLTIME_GAMES = 5;
const HATTRICK_GOALS = 3;

// Mínimo (total de golos, assistências, etc.) para o emblema ser atribuído.
const ALLTIME_MIN_BADGE = {
  goals: 5,
  assists: 5,
  contributions: 5,
  hattricks: 2,
  assistHattricks: 2,
  appearances: 5,
};

const perGameFmt = (v) => `${v.toFixed(2)}/jogo`;
const percentFmt = (v) => `${Math.round(v * 100)}%`;

const ALLTIME_DEFS = [
  {
    key: "goals",
    title: "Mais golos",
    badge: { emoji: "⚽", name: "Prémio Bibota" },
    ratio: "games",
    count: (s) => s.goals,
    formatTotal: (v) => `${v} ${v === 1 ? "golo" : "golos"}`,
    formatAverage: perGameFmt,
  },
  {
    key: "assists",
    title: "Mais assistências",
    badge: { emoji: "👟", name: "Prémio Silvestre Varela" },
    ratio: "games",
    count: (s) => s.assists,
    formatTotal: (v) => `${v} assist.`,
    formatAverage: perGameFmt,
  },
  {
    key: "contributions",
    title: "Mais participações em golos",
    badge: { emoji: "🧠", name: "Prémio Fruno Bernandes" },
    ratio: "games",
    count: (s) => s.goals + s.assists,
    formatTotal: (v) => `${v} part.`,
    formatAverage: perGameFmt,
  },
  {
    key: "hattricks",
    title: "Mais hat-tricks",
    badge: { emoji: "🤖", name: "Prémio Bruto Haaland" },
    ratio: "games",
    count: (s) => s.hattricks,
    formatTotal: (v) => `${v} hat-trick${v === 1 ? "" : "s"}`,
    formatAverage: perGameFmt,
  },
  {
    key: "assistHattricks",
    title: "Mais hat-tricks de assistências",
    badge: { emoji: "🪄", name: "Prémio Alexandre Telles" },
    ratio: "games",
    count: (s) => s.assistHattricks,
    formatTotal: (v) => `${v} hat-trick${v === 1 ? "" : "s"}`,
    formatAverage: perGameFmt,
  },
  {
    key: "appearances",
    title: "Mais presenças",
    badge: { emoji: "📅", name: "Prémio João Pinto" },
    ratio: "group",
    count: (s) => s.games,
    formatTotal: (v) => `${v} ${v === 1 ? "jogo" : "jogos"}`,
    formatAverage: percentFmt,
  },
];

// Recordes de sempre: total e média (por jogo, ou % dos jogos do grupo nas presenças). Só jogos finalizados.
// Desempate para o emblema: total -> menos jogos ganha; média -> mais jogos ganha; depois quem lá chegou primeiro.
function computeAllTime(players, games) {
  const finished = games
    .filter((g) => g.status === "finalizado")
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const stats = {};
  players.forEach((p) => {
    stats[p.id] = { games: 0, goals: 0, assists: 0, hattricks: 0, assistHattricks: 0, reachedAt: {} };
  });
  finished.forEach((g, gameIdx) => {
    g.convocados.forEach((pid) => {
      const st = stats[pid];
      if (!st) return;
      const s = g.stats[pid] || {};
      const goals = Number(s.goals) || 0;
      const assists = Number(s.assists) || 0;
      const before = {};
      ALLTIME_DEFS.forEach((d) => (before[d.key] = d.count(st)));
      st.games += 1;
      st.goals += goals;
      st.assists += assists;
      if (goals >= HATTRICK_GOALS) st.hattricks += 1;
      if (assists >= HATTRICK_GOALS) st.assistHattricks += 1;
      ALLTIME_DEFS.forEach((d) => {
        if (d.count(st) > before[d.key]) st.reachedAt[d.key] = gameIdx;
      });
    });
  });

  // gamesDir: 1 = menos jogos é melhor (totais), -1 = mais jogos é melhor (médias).
  const rank = (rows, gamesDir, minCount) => {
    const sorted = rows
      .filter((r) => r.value > 0)
      .sort(
        (a, b) =>
          b.value - a.value ||
          gamesDir * (a.games - b.games) ||
          a.reachedAt - b.reachedAt ||
          a.player.name.localeCompare(b.player.name)
      );
    const winnerCount = sorted.filter((r) => Math.abs(r.value - sorted[0].value) < 1e-9).length;
    const top = sorted[0];
    const badgeWinners =
      top && top.count >= minCount
        ? sorted.filter(
            (r) => Math.abs(r.value - top.value) < 1e-9 && r.games === top.games && r.reachedAt === top.reachedAt
          )
        : [];
    return { key: "value", rows: sorted, winnerCount, badgeWinners };
  };

  const out = {};
  ALLTIME_DEFS.forEach((d) => {
    const minCount = ALLTIME_MIN_BADGE[d.key];
    const base = players.map((p) => ({
      player: p,
      games: stats[p.id].games,
      count: d.count(stats[p.id]),
      reachedAt: stats[p.id].reachedAt[d.key] ?? Infinity,
    }));
    const total = rank(base.map((r) => ({ ...r, value: r.count })), 1, minCount);
    const average =
      d.ratio === "group"
        ? rank(
            base.map((r) => ({ ...r, games: finished.length, value: finished.length ? r.count / finished.length : 0 })),
            1,
            minCount
          )
        : rank(
            base.filter((r) => r.games >= MIN_ALLTIME_GAMES).map((r) => ({ ...r, value: r.count / r.games })),
            -1,
            minCount
          );
    out[d.key] = { total, average };
  });
  return out;
}

function StreakBadge({ badge, showName = true }) {
  return (
    <span
      className={"streakBadge" + (badge.tier ? " streakBadge-" + badge.tier : "")}
      title={`${badge.name} — ${badge.title} (${badge.value})`}
    >
      <span className="streakBadgeEmoji">{badge.emoji}</span>
      {showName && <span className="streakBadgeName">{badge.name}</span>}
    </span>
  );
}

function StreakCard({ def, streak }) {
  const block = (label, entry) => (
    <div className="streakBlock">
      <div className="streakLabel">{label}</div>
      {entry.value === 0 ? (
        <div className="streakEmpty">—</div>
      ) : (
        <div className="streakRow">
          <span className="streakValue">{entry.value}</span>
          <span className="streakHolders">
            {entry.holders.map((p) => (
              <span key={p.id} className="streakHolder">
                <PlayerAvatar photo={p.photo} size={28} alt={p.name} />
                {p.name}
              </span>
            ))}
          </span>
        </div>
      )}
    </div>
  );
  return (
    <div className="awardCard">
      <div className="streakCardHead">
        <span className="streakCardEmoji" aria-hidden="true">{def.badge.emoji}</span>
        <div>
          <div className="awardTitle">{def.title}</div>
          <div className="streakCardBadgeName">
            {def.badge.name}
            {def.detail && streak.best.value > 0 && ` (${def.detail(streak.best.value)})`}
          </div>
        </div>
      </div>
      {block("All time", streak.best)}
      {block("Sequência atual", streak.current)}
    </div>
  );
}

const FORM_KIND_UI = {
  win: { letter: "V", cls: "formWin" },
  draw: { letter: "E", cls: "formDraw" },
  loss: { letter: "D", cls: "formLoss" },
};

function FormBoxes({ form, onSelect, showLabel }) {
  return (
    <span className="formRow">
      {showLabel && <span className="formLabel">Forma:</span>}
      {form.map((f) => (
        <button
          key={f.gameId}
          type="button"
          className={"formBox " + FORM_KIND_UI[f.kind].cls}
          title={`${f.label || "Jogo"} · ${formatDatePT(f.date)}`}
          onClick={() => onSelect(f.gameId)}
        >
          {FORM_KIND_UI[f.kind].letter}
        </button>
      ))}
    </span>
  );
}

function AwardRows({ award, formatValue, detailOf, emptyText }) {
  const shown = award.rows.slice(0, Math.max(3, award.winnerCount));
  if (shown.length === 0) return <p className="emptyState">{emptyText}</p>;
  return (
    <ul className="awardList">
      {shown.map((r, i) => {
        const winner = i < award.winnerCount;
        return (
          <li key={r.player.id} className={"awardRow" + (winner ? " awardRowWinner" : "")}>
            <span className="awardPos">{winner ? "★" : i + 1}</span>
            <PlayerAvatar photo={r.player.photo} size={winner ? 44 : 28} alt={r.player.name} />
            <span className="awardName">
              {r.player.name}
              {detailOf && <span className="awardDetail">{detailOf(r)}</span>}
            </span>
            <span className="awardValue">{formatValue(r[award.key])}</span>
          </li>
        );
      })}
    </ul>
  );
}

function AwardCard({ title, award, formatValue, detailOf, emptyText }) {
  return (
    <div className="awardCard">
      <div className="awardTitle">{title}</div>
      <AwardRows award={award} formatValue={formatValue} detailOf={detailOf} emptyText={emptyText} />
    </div>
  );
}

function AllTimeCard({ def, data }) {
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  return (
    <div className="awardCard">
      <div className="streakCardHead">
        <span className="streakCardEmoji" aria-hidden="true">{def.badge.emoji}</span>
        <div>
          <div className="awardTitle">{def.title}</div>
          <div className="streakCardBadgeName">{def.badge.name}</div>
        </div>
      </div>
      <div className="streakLabel">Total</div>
      <AwardRows
        award={data.total}
        formatValue={def.formatTotal}
        detailOf={(r) => plural(r.games, "jogo", "jogos")}
        emptyText="—"
      />
      <div className="streakLabel allTimeLabel">
        {def.ratio === "games" ? `Média por jogo (mín. ${MIN_ALLTIME_GAMES} jogos)` : "% dos jogos do grupo"}
      </div>
      <AwardRows
        award={data.average}
        formatValue={def.formatAverage}
        detailOf={(r) => `${r.count} em ${plural(r.games, "jogo", "jogos")}`}
        emptyText="—"
      />
    </div>
  );
}

function AdminLoginModal({ players, onLogin, onClose }) {
  const [playerId, setPlayerId] = useState("");
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!playerId || pin.length !== 4 || busy) return;
    setBusy(true);
    setError("");
    const res = await onLogin(playerId, pin);
    setBusy(false);
    if (!res.ok) {
      setError(authErrorText(res.reason));
      setPin("");
    }
  }

  const sorted = [...players].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="modalOverlay" onClick={onClose}>
      <div className="modalBox" onClick={(e) => e.stopPropagation()}>
        <div className="modalHeaderRow">
          <h3>Entrar como admin</h3>
          <button className="modalCloseBtn" aria-label="Fechar" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="field">
          <label>Quem és tu?</label>
          <select className="input" value={playerId} onChange={(e) => setPlayerId(e.target.value)}>
            <option value="">Escolhe o teu nome…</option>
            {sorted.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>PIN (4 dígitos)</label>
          <input
            className="input"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
            onKeyDown={(e) => e.key === "Enter" && submit()}
          />
        </div>
        {error && <p className="warningText">{error}</p>}
        <div className="modalActionsRow">
          <button className="btn btnGhost" onClick={onClose}>
            Cancelar
          </button>
          <button className="btn btnPrimary" disabled={!playerId || pin.length !== 4 || busy} onClick={submit}>
            Entrar
          </button>
        </div>
      </div>
    </div>
  );
}

// Só o admin principal vê isto: adicionar admins, mudar PINs e remover admins.
function AdminManager({ auth, players }) {
  const [admins, setAdmins] = useState(null);
  const [message, setMessage] = useState("");
  const [target, setTarget] = useState("");
  const [newPin, setNewPin] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editPin, setEditPin] = useState("");
  const [confirmRemoveId, setConfirmRemoveId] = useState(null);

  const creds = { p_player_id: auth.playerId, p_pin: auth.pin };
  const nameOf = (id) => (players.find((p) => p.id === id) || {}).name || "(removido)";
  const cleanPin = (v) => v.replace(/\D/g, "").slice(0, 4);

  async function refresh() {
    const { data: res, error } = await supabase.rpc("admin_list", creds);
    if (error || !res || !res.ok) {
      setMessage(authErrorText(res && res.reason));
      return;
    }
    setAdmins(res.admins);
  }

  useEffect(() => {
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function setPinFor(playerId, pin) {
    const { data: res, error } = await supabase.rpc("admin_set", { ...creds, p_target: playerId, p_new_pin: pin });
    if (error || !res || !res.ok) {
      setMessage(authErrorText(res && res.reason));
      return false;
    }
    setMessage("");
    await refresh();
    return true;
  }

  async function addAdmin() {
    if (await setPinFor(target, newPin)) {
      setTarget("");
      setNewPin("");
    }
  }

  async function changePin(playerId) {
    if (await setPinFor(playerId, editPin)) {
      setEditingId(null);
      setEditPin("");
    }
  }

  async function removeAdmin(playerId) {
    const { data: res, error } = await supabase.rpc("admin_remove", { ...creds, p_target: playerId });
    setConfirmRemoveId(null);
    if (error || !res || !res.ok) {
      setMessage(authErrorText(res && res.reason));
      return;
    }
    setMessage("");
    await refresh();
  }

  const adminIds = new Set((admins || []).map((a) => a.player_id));
  const candidates = players
    .filter((p) => p.active !== false && !adminIds.has(p.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Gerir admins</h3>
      <p className="hint">
        Os admins têm os mesmos poderes que tu, exceto gerir admins. Cada um entra com o seu nome e um PIN de 4 dígitos
        (combina o PIN com cada pessoa em privado). Não consegues ver PINs existentes, só defini-los de novo.
      </p>
      {message && <p className="warningText">{message}</p>}
      {admins === null ? (
        <p className="emptyState">A carregar…</p>
      ) : (
        <ul className="playerList">
          {admins.map((a) => (
            <li key={a.player_id} className="playerRow">
              <div className="playerInfo">
                <span className="playerName">
                  <span className="playerNameText">{nameOf(a.player_id)}</span>
                  <span className="tagRole">{ROLE_LABEL[a.role]}</span>
                </span>
              </div>
              <span className="playerActions">
                {editingId === a.player_id ? (
                  <>
                    <input
                      className="input pinInput"
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder="Novo PIN"
                      value={editPin}
                      onChange={(e) => setEditPin(cleanPin(e.target.value))}
                    />
                    <button className="btn btnPrimary" disabled={editPin.length !== 4} onClick={() => changePin(a.player_id)}>
                      Guardar
                    </button>
                    <button
                      className="btn btnGhost"
                      onClick={() => {
                        setEditingId(null);
                        setEditPin("");
                      }}
                    >
                      Cancelar
                    </button>
                  </>
                ) : confirmRemoveId === a.player_id ? (
                  <>
                    <button className="btn btnDanger" onClick={() => removeAdmin(a.player_id)}>
                      Confirmar
                    </button>
                    <button className="btn btnGhost" onClick={() => setConfirmRemoveId(null)}>
                      Cancelar
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      className="btn btnGhost"
                      onClick={() => {
                        setEditingId(a.player_id);
                        setEditPin("");
                        setConfirmRemoveId(null);
                      }}
                    >
                      Mudar PIN
                    </button>
                    {a.role !== "master" && (
                      <button className="btn btnGhost" onClick={() => setConfirmRemoveId(a.player_id)}>
                        Remover
                      </button>
                    )}
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      <h3>Adicionar admin</h3>
      <div className="fieldRow">
        <select className="input" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Escolhe o jogador…</option>
          {candidates.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <input
          className="input pinInput"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          placeholder="PIN (4 dígitos)"
          value={newPin}
          onChange={(e) => setNewPin(cleanPin(e.target.value))}
        />
        <button className="btn btnPrimary" disabled={!target || newPin.length !== 4} onClick={addAdmin}>
          Adicionar
        </button>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AppRoot />
    </ErrorBoundary>
  );
}

function AppRoot() {
  const [data, setData] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [tab, setTab] = useState("ranking");
  const [tabBeforeConfig, setTabBeforeConfig] = useState("ranking");
  const [auth, setAuth] = useState(null); // { playerId, pin, role } quando há sessão de admin
  const [showLogin, setShowLogin] = useState(false);
  const [showSession, setShowSession] = useState(false);

  const [newPlayerName, setNewPlayerName] = useState("");
  const [newPlayerGK, setNewPlayerGK] = useState(false);
  const [newPlayerPhoto, setNewPlayerPhoto] = useState(null);
  const [showInactive, setShowInactive] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState(null);
  const [enlargedPlayer, setEnlargedPlayer] = useState(null);

  const [openGameId, setOpenGameId] = useState(null);
  const [votingAs, setVotingAs] = useState(null);
  const [voteChoice, setVoteChoice] = useState(null);
  const [gkWarning, setGkWarning] = useState("");
  const [excludedNotice, setExcludedNotice] = useState(null); // { names: string[] } | null
  const [rankingView, setRankingView] = useState("reduzido"); //"full" - toggle to show full ranking
  const [rankingNameCompressed, setRankingNameCompressed] = useState(false);

  // Por defeito mostra o mês anterior ao atual.
  const [awardsMode, setAwardsMode] = useState("month"); // "month" | "year"
  const [awardsYear, setAwardsYear] = useState(() => {
    const d = new Date();
    return d.getMonth() === 0 ? d.getFullYear() - 1 : d.getFullYear();
  });
  const [awardsMonth, setAwardsMonth] = useState(() => {
    const m = new Date().getMonth();
    return m === 0 ? 12 : m;
  });
  const [filters, setFilters] = useState({
    from: "",
    to: "",
    minGames: 0,
    minGoals: 0,
    minAssists: 0,
    minMvps: 0,
    minWins: 0,
    sortBy: "goals",
  });

  const [weightsDraft, setWeightsDraft] = useState(DEFAULT_CONFIG.weights);
  const [confDraft, setConfDraft] = useState(DEFAULT_CONFIG.confidenceGames);
  const [importText, setImportText] = useState("");
  const [importMsg, setImportMsg] = useState("");
  const [confirmImport, setConfirmImport] = useState(false);

  useEffect(() => {
    load();

    // Atualiza em tempo real quando outro browser/telemóvel grava dados novos,
    // para todos verem o mesmo estado sem terem de recarregar a página.
    const channel = supabase
      .channel("app_state_changes")
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "app_state", filter: `id=eq.${STATE_ROW_ID}` },
        (payload) => {
          const next = { ...payload.new.data, config: normalizeConfig(payload.new.data.config) };
          setData(next);
          setWeightsDraft(next.config.weights);
          setConfDraft(next.config.confidenceGames || 5);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, []);

  useEffect(() => {
    const stored = readStoredAdmin();
    if (!stored) return;
    supabase
      .rpc("admin_login", { p_player_id: stored.playerId, p_pin: stored.pin })
      .then(({ data: res, error }) => {
        if (error) return; // sem ligação: fica sem sessão até recarregar
        if (res && res.ok) setAuth({ ...stored, role: res.role });
        else writeStoredAdmin(null);
      });
  }, []);

  async function load() {
    try {
      const { data: row, error } = await supabase
        .from("app_state")
        .select("data")
        .eq("id", STATE_ROW_ID)
        .single();
      if (error) throw error;
      const parsed = row.data || {};
      const next = {
        players: parsed.players || [],
        games: parsed.games || [],
        config: normalizeConfig(parsed.config),
      };
      setData(next);
      setWeightsDraft(next.config.weights);
      setConfDraft(next.config.confidenceGames || 5);
    } catch (e) {
      // Se já havia dados no ecrã, mantém-nos: uma falha de rede não pode esvaziar a app.
      setData((prev) => prev || { players: [], games: [], config: DEFAULT_CONFIG });
    } finally {
      setLoaded(true);
    }
  }

  function dropAdminSession(message) {
    writeStoredAdmin(null);
    setAuth(null);
    setTab((t) => (t === "config" ? "ranking" : t));
    setSaveError(message);
  }

  // Só admins gravam: a base de dados confirma o PIN em cada gravação.
  async function persist(next) {
    if (!auth) {
      setSaveError("Precisas de entrar como admin (✏️) para guardar alterações.");
      return;
    }
    setData(next);
    try {
      const { data: res, error } = await supabase.rpc("admin_save", {
        p_player_id: auth.playerId,
        p_pin: auth.pin,
        p_data: next,
      });
      if (error) throw error;
      if (!res || !res.ok) {
        if (res && (res.reason === "invalid" || res.reason === "locked" || res.reason === "forbidden")) {
          dropAdminSession("A sessão de admin expirou ou o PIN mudou. " + authErrorText(res.reason));
        } else {
          setSaveError(authErrorText(res && res.reason));
        }
        load();
        return;
      }
      setSaveError("");
    } catch (e) {
      setSaveError("Não foi possível guardar. Verifica a ligação e tenta novamente.");
    }
  }

  // Fecha automaticamente a votação de qualquer jogo cujo prazo de 24h já
  // tenha passado, aplicando o desempate. Corre sempre que os dados mudam
  // (ex: ao abrir a app, ou depois de qualquer ação) — usa a hora real do
  // relógio do dispositivo em cada verificação, sem precisar de nenhum
  // temporizador contínuo em segundo plano (isso estava a causar
  // instabilidade no browser). Quem fecha é a base de dados (qualquer pessoa
  // pode pedir, mas só fecha o que já passou do prazo).
  useEffect(() => {
    if (!data) return;
    const nowTs = Date.now();
    const hasDue = data.games.some(
      (g) => g.status === "votacao" && g.votingDeadline && new Date(g.votingDeadline).getTime() <= nowTs
    );
    if (!hasDue) return;
    supabase.rpc("close_expired_votings").then(({ data: changed, error }) => {
      if (!error && changed === true) load();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  if (!loaded || !data) {
    return (
      <div className="app">
        <style>{styles}</style>
        <div className="loadingScreen">A carregar dados…</div>
      </div>
    );
  }

  const players = data.players;
  const games = data.games;
  const config = data.config;
  const rankingMap = computeRanking(players, games, config);
  const activePlayers = players.filter((p) => p.active !== false);

  function playerName(id) {
    const p = players.find((x) => x.id === id);
    return p ? p.name : "(removido)";
  }

  function gamesPlayedCount(playerId) {
    return games.filter((g) => g.convocados.includes(playerId)).length;
  }

  // ---- Jogadores ----
  function handlePhotoFile(e, onResult) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    resizeImageToDataURL(file)
      .then(onResult)
      .catch((err) => console.error("f-tracker: falha ao processar foto", err));
  }

  function addPlayer() {
    const name = newPlayerName.trim();
    if (!name) return;
    const p = { id: uid(), name, isGK: newPlayerGK, isInjured: false, active: true, photo: newPlayerPhoto || null };
    persist({ ...data, players: [...players, p] });
    setNewPlayerName("");
    setNewPlayerGK(false);
    setNewPlayerPhoto(null);
  }

  function updatePlayerPhoto(id, photo) {
    persist({ ...data, players: players.map((p) => (p.id === id ? { ...p, photo } : p)) });
  }

  function toggleActive(id, active) {
    persist({ ...data, players: players.map((p) => (p.id === id ? { ...p, active } : p)) });
  }

  function removePlayer(id) {
    if (gamesPlayedCount(id) > 0) {
      toggleActive(id, false);
    } else {
      persist({ ...data, players: players.filter((p) => p.id !== id) });
    }
    setConfirmRemoveId(null);
  }

  function toggleGK(id) {
    persist({ ...data, players: players.map((p) => (p.id === id ? { ...p, isGK: !p.isGK } : p)) });
  }

  function toggleInjured(id) {
    persist({ ...data, players: players.map((p) => (p.id === id ? { ...p, isInjured: !p.isInjured } : p)) });
  }

  // ---- Jogos ----
  function addGame() {
    const g = emptyGame(games.length + 1);
    persist({ ...data, games: [g, ...games] });
    setOpenGameId(g.id);
  }

  function updateGame(gameId, updater) {
    const next = games.map((g) => (g.id === gameId ? updater(g) : g));
    persist({ ...data, games: next });
  }

  function toggleConvocado(gameId, playerId) {
    const game = games.find((g) => g.id === gameId);
    const player = players.find((p) => p.id === playerId);
    const has = game.convocados.includes(playerId);

    if (!has && player && player.isGK) {
      const currentGKs = game.convocados.filter((id) => {
        const p = players.find((x) => x.id === id);
        return p && p.isGK;
      }).length;
      if (currentGKs >= 2) {
        setGkWarning("Só podes convocar 2 guarda-redes por jogo.");
        return;
      }
    }
    setGkWarning("");
    updateGame(gameId, (g) => ({
      ...g,
      convocados: has ? g.convocados.filter((x) => x !== playerId) : [...g.convocados, playerId],
    }));
  }

  function gerarEquipasParaJogo(gameId) {
    const game = games.find((g) => g.id === gameId);
    if (!game) return;
    const { kept, excluded } = pickConvocadosWithinLimit(game.convocados, rankingMap, MAX_CONVOCADOS);
    updateGame(gameId, (g) => {
      const { teamA, teamB } = gerarEquipas(kept, players, rankingMap);
      return { ...g, convocados: kept, teamA, teamB, status: "equipas" };
    });
    if (excluded.length > 0) {
      setExcludedNotice({ names: excluded.map(playerName) });
    }
  }

  function swapPlayers(gameId, idA, idB) {
    updateGame(gameId, (g) => {
      const inA = (id) => g.teamA.includes(id);
      const inB = (id) => g.teamB.includes(id);
      if (inA(idA) === inA(idB)) return g; // têm de estar em equipas diferentes
      const teamA = g.teamA.map((x) => (x === idA ? idB : x === idB ? idA : x));
      const teamB = g.teamB.map((x) => (x === idA ? idB : x === idB ? idA : x));
      return { ...g, teamA, teamB };
    });
  }

  function goToResultado(gameId) {
    updateGame(gameId, (g) => ({ ...g, status: "jogo" }));
  }

  function setScore(gameId, side, value) {
    updateGame(gameId, (g) => ({ ...g, score: { ...g.score, [side]: Number(value) || 0 } }));
  }

  function setStat(gameId, playerId, field, value) {
    updateGame(gameId, (g) => {
      const current = g.stats[playerId] || { goals: 0, assists: 0 };
      return {
        ...g,
        stats: { ...g.stats, [playerId]: { ...current, [field]: Number(value) || 0 } },
      };
    });
  }

  function openVoting(gameId) {
    const deadline = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    updateGame(gameId, (g) => ({ ...g, status: "votacao", votingDeadline: deadline }));
  }

  async function submitVote(gameId, voterId, votedForId) {
    if (!voterId || !votedForId) return;
    setVoteChoice(null);
    const { data: res, error } = await supabase.rpc("cast_vote", {
      p_game_id: gameId,
      p_voter_id: voterId,
      p_voted_for_id: votedForId,
    });
    if (error || !res || !res.ok) {
      setSaveError(VOTE_ERROR_TEXT[res && res.reason] || "Não foi possível registar o voto. Tenta novamente.");
    } else {
      setSaveError("");
    }
    load();
  }

  async function addSpectator(gameId, playerId) {
    const { data: res, error } = await supabase.rpc("add_spectator", { p_game_id: gameId, p_player_id: playerId });
    if (error || !res || !res.ok) {
      setSaveError(VOTE_ERROR_TEXT[res && res.reason] || "Não foi possível adicionar o espectador.");
    } else {
      setSaveError("");
    }
    load();
  }

  function removeSpectator(gameId, playerId) {
    updateGame(gameId, (g) => ({
      ...g,
      spectators: (g.spectators || []).filter((id) => id !== playerId),
      mvpVotes: g.mvpVotes.filter((v) => v.voterId !== playerId),
    }));
    if (votingAs === playerId) {
      setVotingAs(null);
      setVoteChoice(null);
    }
  }

  function finalizeGame(gameId) {
    updateGame(gameId, (g) => ({ ...g, status: "finalizado" }));
  }

  function reopenGame(gameId) {
    updateGame(gameId, (g) => ({ ...g, status: "jogo", votingDeadline: null }));
  }

  function removeGame(gameId) {
    persist({ ...data, games: games.filter((g) => g.id !== gameId) });
    if (openGameId === gameId) setOpenGameId(null);
    setConfirmRemoveId(null);
  }

  // ---- Configurações ----
  function saveWeights() {
    persist({
      ...data,
      config: { ...config, weights: weightsDraft, confidenceGames: Number(confDraft) || 5 },
    });
  }

  // ---- Cópia de segurança ----
  function exportBackup() {
    try {
      const json = JSON.stringify(data, null, 2);
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `futebol-das-segundas-backup-${todayISO()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (e) {
      setImportMsg("Não foi possível gerar o ficheiro de backup neste dispositivo.");
    }
  }

  function runImport() {
    try {
      const parsed = JSON.parse(importText);
      if (!parsed || !Array.isArray(parsed.players) || !Array.isArray(parsed.games)) {
        setImportMsg("Este ficheiro não parece ser um backup válido desta app.");
        return;
      }
      const next = {
        players: parsed.players,
        games: parsed.games,
        config: normalizeConfig(parsed.config),
      };
      persist(next);
      setWeightsDraft(next.config.weights);
      setConfDraft(next.config.confidenceGames || 5);
      setImportMsg("Dados restaurados com sucesso.");
      setImportText("");
      setConfirmImport(false);
    } catch (e) {
      setImportMsg("Não consegui ler este ficheiro — confirma que colaste o JSON completo do backup.");
    }
  }

  // ---- Estatísticas ----
  function statsForPlayers() {
    const filteredGames = games.filter(
      (g) => g.status === "finalizado" && within(g.date, filters.from, filters.to)
    );
    const map = computeRanking(players, filteredGames, config);
    let rows = players.map((p) => ({ player: p, ...map[p.id] }));
    rows = rows.filter(
      (r) =>
        r.games >= Number(filters.minGames || 0) &&
        r.goals >= Number(filters.minGoals || 0) &&
        r.assists >= Number(filters.minAssists || 0) &&
        r.mvps >= Number(filters.minMvps || 0) &&
        r.wins >= Number(filters.minWins || 0)
    );
    rows.sort((a, b) => b[filters.sortBy] - a[filters.sortBy]);
    return rows;
  }

  function setPeriodPreset(preset) {
    const today = todayISO();
    if (preset === "all") setFilters((f) => ({ ...f, from: "", to: "" }));
    else if (preset === "month") {
      const d = new Date();
      const first = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
      setFilters((f) => ({ ...f, from: first, to: today }));
    } else if (preset === "30d") {
      const d = new Date();
      d.setDate(d.getDate() - 30);
      setFilters((f) => ({ ...f, from: d.toISOString().slice(0, 10), to: today }));
    }
  }

  const ranking = players
    .map((p) => ({ player: p, ...rankingMap[p.id] }))
    .sort((a, b) => b.norm - a.norm || b.games - a.games);

  const reducedRankingMinGames = Math.max(1, config.confidenceGames || 5);
  const displayedRanking =
    rankingView === "reduzido"
      ? ranking.filter((r) => r.games >= reducedRankingMinGames)
      : ranking;

  const sortedGames = [...games].sort((a, b) => (a.date < b.date ? 1 : -1));

  function goToGame(gameId) {
    setTab("jogos");
    setOpenGameId(gameId);
    setTimeout(() => {
      const el = document.getElementById("game-" + gameId);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
  }

  const isAdmin = !!auth;
  const isMaster = !!auth && auth.role === "master";
  const isSubpage = tab === "config" || tab === "jogadores";

  function openSubpage(id) {
    if (!isSubpage) setTabBeforeConfig(tab);
    setTab(id);
  }

  async function adminLogin(playerId, pin) {
    const { data: res, error } = await supabase.rpc("admin_login", { p_player_id: playerId, p_pin: pin });
    if (error) return { ok: false, reason: "error" };
    if (!res || !res.ok) return res || { ok: false, reason: "error" };
    writeStoredAdmin({ playerId, pin });
    setAuth({ playerId, pin, role: res.role });
    setSaveError("");
    setShowLogin(false);
    return { ok: true };
  }

  function adminLogout() {
    dropAdminSession("");
    setShowSession(false);
  }

  const allTime = tab === "alltimes" || tab === "ranking" ? computeAllTime(players, games) : null;
  const streaks = tab === "streaks" || tab === "ranking" ? computeStreaks(players, games) : null;
  const badgesByPlayer = tab === "ranking" && streaks ? computeBadgesByPlayer(streaks, allTime) : {};

  let awards = null;
  let awardsTitle = "";
  const monthsWithGames = new Set();
  if (tab === "destaques") {
    const { from, to } = periodBounds(awardsMode, awardsYear, awardsMonth);
    awards = computePeriodAwards(players, games, config, from, to);
    awardsTitle =
      awardsMode === "year" ? `Destaques de ${awardsYear}` : `${MONTH_NAMES_PT[awardsMonth - 1]} ${awardsYear}`;
    games.forEach((g) => {
      if (g.status === "finalizado") monthsWithGames.add(g.date.slice(0, 7));
    });
  }
  return (
    <div className="app">
      <style>{styles}</style>

      <header className="header">
        {isSubpage && (
          <button className="headerBackBtn" onClick={() => setTab(tabBeforeConfig)} aria-label="Voltar" title="Voltar">
            ← Voltar
          </button>
        )}
        {!isSubpage && (
          <div className="headerIcons">
            <button
              className={"headerIconBtn" + (isAdmin ? " headerIconActive" : "")}
              onClick={() => (isAdmin ? setShowSession(true) : setShowLogin(true))}
              aria-label={isAdmin ? "Sessão de admin" : "Entrar como admin"}
              title={isAdmin ? "Sessão de admin" : "Entrar como admin"}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" />
              </svg>
            </button>
            <button
              className="headerIconBtn"
              onClick={() => openSubpage("jogadores")}
              aria-label="Jogadores"
              title="Jogadores"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="12" cy="8" r="4.2" />
                <path d="M3.5 21c0-4.7 3.8-7.5 8.5-7.5s8.5 2.8 8.5 7.5z" />
              </svg>
            </button>
            {isAdmin && (
              <button
                className="headerIconBtn"
                onClick={() => openSubpage("config")}
                aria-label="Configurações"
                title="Configurações"
              >
                ⚙
              </button>
            )}
          </div>
        )}
        <div className="wordmark">Futebol das Segundas</div>
      </header>

      <nav className="nav">
        {[
          ["ranking", "Ranking"],
          ["destaques", "Destaques"],
          ["jogos", "Jogos"],
          ["estatisticas", "Estatísticas"],
          ["streaks", "Streaks"],
          ["alltimes", "All Times"],
        ].map(([id, label]) => (
          <button
            key={id}
            className={"navBtn" + (tab === id ? " navBtnActive" : "")}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {saveError && <div className="errorBar">{saveError}</div>}

      <main className="main">
        {tab === "jogadores" && (
          <section className="panel">
            {isAdmin && (
              <div className="card">
                <h2>Adicionar jogador</h2>
                <div className="fieldRow">
                  <label className="avatarPicker" title="Escolher foto">
                    <input
                      type="file"
                      accept="image/*"
                      className="avatarPickerInput"
                      onChange={(e) => handlePhotoFile(e, (url) => setNewPlayerPhoto(url))}
                    />
                    <PlayerAvatar photo={newPlayerPhoto} size={40} alt="" />
                  </label>
                  <input
                    className="input"
                    placeholder="Nome do jogador"
                    value={newPlayerName}
                    onChange={(e) => setNewPlayerName(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && addPlayer()}
                  />
                  <label className="checkboxLabel">
                    <input
                      type="checkbox"
                      checked={newPlayerGK}
                      onChange={(e) => setNewPlayerGK(e.target.checked)}
                    />
                    Guarda-redes
                  </label>
                  <button className="btn btnPrimary" onClick={addPlayer}>
                    Adicionar
                  </button>
                </div>
              </div>
            )}

            <div className="card">
              <div className="cardHeaderRow">
                <h2>Lista de jogadores ({activePlayers.length})</h2>
                <label className="checkboxLabel">
                  <input
                    type="checkbox"
                    checked={showInactive}
                    onChange={(e) => setShowInactive(e.target.checked)}
                  />
                  Mostrar inativos
                </label>
              </div>
              {players.length === 0 && (
                <p className="emptyState">
                  {isAdmin ? "Ainda não há jogadores. Adiciona o primeiro acima." : "Ainda não há jogadores."}
                </p>
              )}
              <ul className="playerList">
                {players
                  .filter((p) => showInactive || p.active !== false)
                  .map((p) => (
                    <li key={p.id} className={"playerRow" + (p.active === false ? " playerInactive" : "")}>
                      <div className="playerInfo">
                        {isAdmin ? (
                          <label className="avatarPicker" title="Alterar foto">
                            <input
                              type="file"
                              accept="image/*"
                              className="avatarPickerInput"
                              onChange={(e) => handlePhotoFile(e, (url) => updatePlayerPhoto(p.id, url))}
                            />
                            <PlayerAvatar photo={p.photo} size={40} alt={p.name} />
                          </label>
                        ) : (
                          <PlayerAvatar photo={p.photo} size={40} alt={p.name} />
                        )}
                        <span className="playerName">
                          <span className="playerNameText">{p.name}</span>
                          {p.isGK && <span className="tagGK">GR</span>}
                          {p.isInjured && <span className="tagInjured" title="Lesionado">✚</span>}
                          {p.active === false && <span className="tagInactive">inativo</span>}
                        </span>
                      </div>
                      {isAdmin && (
                        <span className="playerActions">
                          <label className="checkboxLabel">
                            <input
                              type="checkbox"
                              checked={!!p.isInjured}
                              onChange={() => toggleInjured(p.id)}
                            />
                            Lesionado
                          </label>
                          {p.photo && (
                            <button className="btn btnGhost" onClick={() => updatePlayerPhoto(p.id, null)}>
                              Remover foto
                            </button>
                          )}
                          <button className="btn btnGhost" onClick={() => toggleGK(p.id)}>
                            {p.isGK ? "Remover GR" : "Marcar GR"}
                          </button>
                          {p.active === false ? (
                            <button className="btn btnGhost" onClick={() => toggleActive(p.id, true)}>
                              Reativar
                            </button>
                          ) : confirmRemoveId === p.id ? (
                            <>
                              <button className="btn btnDanger" onClick={() => removePlayer(p.id)}>
                                Confirmar
                              </button>
                              <button className="btn btnGhost" onClick={() => setConfirmRemoveId(null)}>
                                Cancelar
                              </button>
                            </>
                          ) : (
                            <button className="btn btnGhost" onClick={() => setConfirmRemoveId(p.id)}>
                              Remover
                            </button>
                          )}
                        </span>
                      )}
                    </li>
                  ))}
              </ul>
            </div>
          </section>
        )}

        {tab === "jogos" && (
          <section className="panel">
            <div className="cardHeaderRow">
              <h2>Jogos</h2>
              {isAdmin && (
                <button className="btn btnPrimary" onClick={addGame}>
                  + Novo jogo
                </button>
              )}
            </div>

            {sortedGames.length === 0 && <p className="emptyState">Ainda não há jogos registados.</p>}

            <ul className="gameList">
              {sortedGames.map((g) => (
                <GameCard
                  key={g.id}
                  game={g}
                  isAdmin={isAdmin}
                  open={openGameId === g.id}
                  onToggleOpen={() => setOpenGameId(openGameId === g.id ? null : g.id)}
                  players={players}
                  activePlayers={activePlayers}
                  playerName={playerName}
                  rankingMap={rankingMap}
                  onToggleConvocado={(pid) => toggleConvocado(g.id, pid)}
                  gkWarning={g.id === openGameId ? gkWarning : ""}
                  onUpdateLabel={(label) => updateGame(g.id, (gg) => ({ ...gg, label }))}
                  onUpdateDate={(date) => updateGame(g.id, (gg) => ({ ...gg, date }))}
                  onGerarEquipas={() => gerarEquipasParaJogo(g.id)}
                  onSwap={(idA, idB) => swapPlayers(g.id, idA, idB)}
                  onGoToResultado={() => goToResultado(g.id)}
                  onSetScore={(side, v) => setScore(g.id, side, v)}
                  onSetStat={(pid, field, v) => setStat(g.id, pid, field, v)}
                  votingAs={votingAs}
                  voteChoice={voteChoice}
                  setVotingAs={setVotingAs}
                  setVoteChoice={setVoteChoice}
                  onSubmitVote={(voterId, votedForId) => submitVote(g.id, voterId, votedForId)}
                  onAddSpectator={(pid) => addSpectator(g.id, pid)}
                  onRemoveSpectator={(pid) => removeSpectator(g.id, pid)}
                  onOpenVoting={() => openVoting(g.id)}
                  onFinalize={() => finalizeGame(g.id)}
                  onReopen={() => reopenGame(g.id)}
                  confirmRemoveId={confirmRemoveId}
                  setConfirmRemoveId={setConfirmRemoveId}
                  onRemoveGame={() => removeGame(g.id)}
                />
              ))}
            </ul>
          </section>
        )}

        {tab === "ranking" && (
          <section className="panel">
            <h2>Ranking geral</h2>
            <button
              className="btn btnGhost"
              onClick={() => setRankingView((v) => (v === "reduzido" ? "full" : "reduzido"))}
            >
              {rankingView === "reduzido" ? "Mostrar Ranking Completo" : "Mostrar Ranking Reduzido"}
            </button>
            <div
              className={"tableWrap" + (RANKING_MOBILE_LAYOUT === "cards" ? " tableWrapCardsMode" : "")}
              onScroll={(e) => setRankingNameCompressed(e.currentTarget.scrollLeft > 8)}
            >
              <table className={"table" + (RANKING_MOBILE_LAYOUT === "frozen" ? " rankingFrozen" : "")}>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Foto</th>
                    <th>Jogador</th>
                    <th>Score</th>
                    <th>Valor de Mercado</th>
                    <th>J</th>
                    <th>V</th>
                    <th>E</th>
                    <th>D</th>
                    <th>GD</th>
                    <th>Golos</th>
                    <th>Assist.</th>
                    <th>MVP</th>
                    <th>Forma</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedRanking.map((r, i) => (
                    <tr key={r.player.id} className={r.player.active === false ? "rowInactive" : ""}>
                      <td>{i + 1}</td>
                      <td className="avatarCell">
                        <button
                          type="button"
                          className="avatarBtn"
                          onClick={() => setEnlargedPlayer(r.player)}
                          aria-label={`Ver foto de ${r.player.name}`}
                        >
                          <PlayerAvatar photo={r.player.photo} size={32} alt={r.player.name} />
                        </button>
                      </td>
                      <td className={"rankingNameCell" + (rankingNameCompressed ? " rankingNameCellCompressed" : "")}>
                        {rankingNameCompressed ? r.player.name.trim().slice(0, 3) : r.player.name}
                        {r.player.isGK && <span className="tagGK">GR</span>}
                        {r.player.isInjured && <span className="tagInjured" title="Lesionado">✚</span>}
                        {!rankingNameCompressed &&
                          (badgesByPlayer[r.player.id] || []).map((b) => (
                            <StreakBadge key={b.key} badge={b} showName={false} />
                          ))}
                      </td>
                      <td className="scoreCell">{r.norm.toFixed(1)}</td>
                      <td className="scoreCell">{formatMarketValue(marketValue(r.norm))}</td>
                      <td>{r.games}</td>
                      <td>{r.wins}</td>
                      <td>{r.draws}</td>
                      <td>{r.losses}</td>
                      <td>{formatGoalDiff(r.goalDiff)}</td>
                      <td>{r.goals}</td>
                      <td>{r.assists}</td>
                      <td>{r.mvps}</td>
                      <td>
                        <FormBoxes form={r.form} onSelect={goToGame} />
                      </td>
                    </tr>
                  ))}
                  {ranking.length === 0 && (
                    <tr>
                      <td colSpan={14} className="emptyState">
                        Ainda não há jogadores.
                      </td>
                    </tr>
                  )}
                  {ranking.length > 0 && displayedRanking.length === 0 && (
                    <tr>
                      <td colSpan={14} className="emptyState">
                        Ainda nenhum jogador atingiu o mínimo de {reducedRankingMinGames} jogos.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            {RANKING_MOBILE_LAYOUT === "cards" && (
              <ul className="rankingCards">
                {displayedRanking.map((r, i) => (
                  <li
                    key={r.player.id}
                    className={"rankingCard" + (r.player.active === false ? " rowInactive" : "")}
                  >
                    <div className="rankingCardHeader">
                      <span className="rankingCardPos">#{i + 1}</span>
                      <button
                        type="button"
                        className="avatarBtn"
                        onClick={() => setEnlargedPlayer(r.player)}
                        aria-label={`Ver foto de ${r.player.name}`}
                      >
                        <PlayerAvatar photo={r.player.photo} size={36} alt={r.player.name} />
                      </button>
                      <span className="rankingCardName">
                        {r.player.name}
                        {r.player.isGK && <span className="tagGK">GR</span>}
                        {r.player.isInjured && <span className="tagInjured" title="Lesionado">✚</span>}
                      </span>
                      <div className="rankingCardHighlights">
                        <div className="rankingCardHighlight">
                          <span className="rankingCardHighlightLabel">Score</span>
                          <span className="rankingCardScore">{r.norm.toFixed(1)}</span>
                        </div>
                        <div className="rankingCardHighlight">
                          <span className="rankingCardHighlightLabel">Valor</span>
                          <span className="rankingCardScore">{formatMarketValue(marketValue(r.norm))}</span>
                        </div>
                      </div>
                    </div>
                    <div className="rankingCardStats">
                      <span><b>{r.games}</b> J</span>
                      <span><b>{r.wins}</b> V</span>
                      <span><b>{r.draws}</b> E</span>
                      <span><b>{r.losses}</b> D</span>
                      <span><b>{formatGoalDiff(r.goalDiff)}</b> GD</span>
                      <span><b>{r.goals}</b> golos</span>
                      <span><b>{r.assists}</b> assist.</span>
                      <span><b>{r.mvps}</b> MVP</span>
                    </div>
                    {(badgesByPlayer[r.player.id] || []).length > 0 && (
                      <div className="rankingCardBadges">
                        {badgesByPlayer[r.player.id].map((b) => (
                          <StreakBadge key={b.key} badge={b} showName={SHOW_BADGE_NAME_ON_CARD} />
                        ))}
                      </div>
                    )}
                    {r.form.length > 0 && (
                      <div className="rankingCardForm">
                        <FormBoxes form={r.form} onSelect={goToGame} showLabel />
                      </div>
                    )}
                  </li>
                ))}
                {ranking.length === 0 && <li className="emptyState">Ainda não há jogadores.</li>}
                {ranking.length > 0 && displayedRanking.length === 0 && (
                  <li className="emptyState">
                    Ainda nenhum jogador atingiu o mínimo de {reducedRankingMinGames} jogos.
                  </li>
                )}
              </ul>
            )}
          </section>
        )}

        {tab === "destaques" && awards && (
          <section className="panel">
            <h2>Destaques</h2>
            <div className="card">
              <div className="presetRow">
                <button
                  className={"btn btnGhost" + (awardsMode === "month" ? " btnToggleActive" : "")}
                  onClick={() => setAwardsMode("month")}
                >
                  Por mês
                </button>
                <button
                  className={"btn btnGhost" + (awardsMode === "year" ? " btnToggleActive" : "")}
                  onClick={() => setAwardsMode("year")}
                >
                  Por ano
                </button>
              </div>
              <div className="awardsYearRow">
                <button className="btn btnGhost btnTiny" onClick={() => setAwardsYear((y) => y - 1)} aria-label="Ano anterior">
                  ‹
                </button>
                <span className="awardsYear">{awardsYear}</span>
                <button className="btn btnGhost btnTiny" onClick={() => setAwardsYear((y) => y + 1)} aria-label="Ano seguinte">
                  ›
                </button>
              </div>
              {awardsMode === "month" && (
                <div className="monthGrid">
                  {MONTH_NAMES_PT.map((name, i) => {
                    const key = `${awardsYear}-${String(i + 1).padStart(2, "0")}`;
                    return (
                      <button
                        key={key}
                        className={
                          "monthBtn" +
                          (awardsMonth === i + 1 ? " monthBtnActive" : "") +
                          (monthsWithGames.has(key) ? "" : " monthBtnEmpty")
                        }
                        onClick={() => setAwardsMonth(i + 1)}
                      >
                        {name.slice(0, 3)}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <h3>{awardsTitle}</h3>
            <p className="hint">
              {awards.gamesCount === 0
                ? "Sem jogos finalizados neste período."
                : `${awards.gamesCount} ${awards.gamesCount === 1 ? "jogo" : "jogos"} neste período.`}
            </p>

            <div className="awardsGrid">
              <AwardCard
                title="Jogador do período"
                award={awards.improvers}
                formatValue={(v) => `+${v.toFixed(1)}`}
                detailOf={(r) =>
                  `${r.scoreBefore == null ? "novo" : r.scoreBefore.toFixed(1)} → ${r.scoreAfter.toFixed(1)}` +
                  ` · ${r.posBefore ? "#" + r.posBefore : "—"} → #${r.posAfter}`
                }
                emptyText="Ninguém subiu de score."
              />
              <AwardCard
                title="Melhor marcador"
                award={awards.scorers}
                formatValue={(v) => `${v} ${v === 1 ? "golo" : "golos"}`}
                emptyText="Sem golos registados."
              />
              <AwardCard
                title="Melhor assistente"
                award={awards.assisters}
                formatValue={(v) => `${v} assist.`}
                emptyText="Sem assistências registadas."
              />
              <AwardCard
                title="MVP do período"
                award={awards.mvps}
                formatValue={(v) => `${v} MVP`}
                emptyText="Sem MVPs atribuídos."
              />
            </div>
          </section>
        )}

        {tab === "streaks" && streaks && (
          <section className="panel">
            <h2>Streaks</h2>
            <div className="awardsGrid">
              {STREAK_DEFS.map((d) => (
                <StreakCard key={d.key} def={d} streak={streaks[d.key]} />
              ))}
            </div>
          </section>
        )}

        {tab === "alltimes" && allTime && (
          <section className="panel">
            <h2>All Times</h2>
            <div className="awardsGrid">
              {ALLTIME_DEFS.map((d) => (
                <AllTimeCard key={d.key} def={d} data={allTime[d.key]} />
              ))}
            </div>
          </section>
        )}

        {tab === "estatisticas" && (
          <section className="panel">
            <h2>Estatísticas</h2>
            <div className="card">
              <div className="fieldGrid">
                <div className="field">
                  <label>De</label>
                  <input
                    className="input"
                    type="date"
                    value={filters.from}
                    onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Até</label>
                  <input
                    className="input"
                    type="date"
                    value={filters.to}
                    onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Mín. jogos</label>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    value={filters.minGames}
                    onChange={(e) => setFilters((f) => ({ ...f, minGames: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Mín. golos</label>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    value={filters.minGoals}
                    onChange={(e) => setFilters((f) => ({ ...f, minGoals: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Mín. assistências</label>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    value={filters.minAssists}
                    onChange={(e) => setFilters((f) => ({ ...f, minAssists: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Mín. vitórias</label>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    value={filters.minWins}
                    onChange={(e) => setFilters((f) => ({ ...f, minWins: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Mín. MVPs</label>
                  <input
                    className="input"
                    type="number"
                    min="0"
                    value={filters.minMvps}
                    onChange={(e) => setFilters((f) => ({ ...f, minMvps: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label>Ordenar por</label>
                  <select
                    className="input"
                    value={filters.sortBy}
                    onChange={(e) => setFilters((f) => ({ ...f, sortBy: e.target.value }))}
                  >
                    <option value="goals">Golos</option>
                    <option value="assists">Assistências</option>
                    <option value="wins">Vitórias</option>
                    <option value="games">Jogos</option>
                    <option value="mvps">MVPs</option>
                    <option value="norm">Score</option>
                    <option value="goalDiff">Diferença de golos</option>
                  </select>
                </div>
              </div>
              <div className="presetRow">
                <button className="btn btnGhost" onClick={() => setPeriodPreset("all")}>
                  Todos os jogos
                </button>
                <button className="btn btnGhost" onClick={() => setPeriodPreset("month")}>
                  Este mês
                </button>
                <button className="btn btnGhost" onClick={() => setPeriodPreset("30d")}>
                  Últimos 30 dias
                </button>
              </div>
            </div>

            <div className="tableWrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Jogador</th>
                    <th>Jogos</th>
                    <th>V</th>
                    <th>E</th>
                    <th>D</th>
                    <th>GD</th>
                    <th>Golos</th>
                    <th>Assist.</th>
                    <th>MVP</th>
                  </tr>
                </thead>
                <tbody>
                  {statsForPlayers().map((r) => (
                    <tr key={r.player.id}>
                      <td>
                        {r.player.name}
                        {r.player.isInjured && <span className="tagInjured" title="Lesionado">✚</span>}
                      </td>
                      <td>{r.games}</td>
                      <td>{r.wins}</td>
                      <td>{r.draws}</td>
                      <td>{r.losses}</td>
                      <td>{formatGoalDiff(r.goalDiff)}</td>
                      <td>{r.goals}</td>
                      <td>{r.assists}</td>
                      <td>{r.mvps}</td>
                    </tr>
                  ))}
                  {statsForPlayers().length === 0 && (
                    <tr>
                      <td colSpan={9} className="emptyState">
                        Nenhum jogador cumpre estes filtros.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {tab === "config" && isAdmin && (
          <section className="panel">
            <h2>Configurações do ranking</h2>
            <div className="card">
              <div className="fieldGrid">
                {[
                  ["win", "Vitória"],
                  ["draw", "Empate"],
                  ["loss", "Derrota (penalização)"],
                  ["goal", "Golo"],
                  ["assist", "Assistência"],
                  ["mvp", "Prémio MVP"],
                  ["conceded", "Golos sofridos (guarda-redes)"],
                ].map(([key, label]) => (
                  <div className="field" key={key}>
                    <label>{label}</label>
                    <input
                      className="input"
                      type="number"
                      step="0.1"
                      value={weightsDraft[key]}
                      onChange={(e) =>
                        setWeightsDraft((w) => ({ ...w, [key]: Number(e.target.value) }))
                      }
                    />
                  </div>
                ))}
              </div>

              <h3>Estabilização do ranking</h3>
              <div className="field" style={{ maxWidth: "220px", marginBottom: "1rem" }}>
                <label>Jogos até estabilizar</label>
                <input
                  className="input"
                  type="number"
                  min="1"
                  step="1"
                  value={confDraft}
                  onChange={(e) => setConfDraft(e.target.value)}
                />
              </div>

              <button className="btn btnPrimary" onClick={saveWeights}>
                Guardar configurações
              </button>
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Cópia de segurança</h3>
              <button className="btn btnGhost" onClick={exportBackup}>
                Descarregar backup (.json)
              </button>

              <h3>Restaurar backup</h3>
              <textarea
                className="input"
                style={{ width: "100%", minHeight: "100px", fontFamily: "monospace", fontSize: "0.75rem" }}
                value={importText}
                onChange={(e) => {
                  setImportText(e.target.value);
                  setImportMsg("");
                  setConfirmImport(false);
                }}
                placeholder="Cola aqui o JSON do backup…"
              />
              {importMsg && <p className="hint">{importMsg}</p>}
              {confirmImport ? (
                <div className="fieldRow">
                  <span className="warningText">Isto substitui todos os dados atuais. Confirmas?</span>
                  <button className="btn btnDanger" onClick={runImport}>
                    Sim, restaurar
                  </button>
                  <button className="btn btnGhost" onClick={() => setConfirmImport(false)}>
                    Cancelar
                  </button>
                </div>
              ) : (
                <button
                  className="btn btnGhost"
                  disabled={!importText.trim()}
                  onClick={() => setConfirmImport(true)}
                >
                  Restaurar a partir do texto acima
                </button>
              )}
            </div>

            {isMaster && <AdminManager auth={auth} players={players} />}
          </section>
        )}
      </main>

      {showLogin && <AdminLoginModal players={players} onLogin={adminLogin} onClose={() => setShowLogin(false)} />}

      {showSession && auth && (
        <div className="modalOverlay" onClick={() => setShowSession(false)}>
          <div className="modalBox" onClick={(e) => e.stopPropagation()}>
            <div className="modalHeaderRow">
              <h3>Sessão de admin</h3>
              <button className="modalCloseBtn" aria-label="Fechar" onClick={() => setShowSession(false)}>
                ×
              </button>
            </div>
            <p>
              Entraste como <strong>{playerName(auth.playerId)}</strong>
              <span className="tagRole">{ROLE_LABEL[auth.role]}</span>
            </p>
            <div className="modalActionsRow">
              <button className="btn btnGhost" onClick={() => setShowSession(false)}>
                Fechar
              </button>
              <button className="btn btnPrimary" onClick={adminLogout}>
                Terminar sessão
              </button>
            </div>
          </div>
        </div>
      )}

      {enlargedPlayer && (
        <div className="lightboxOverlay" onClick={() => setEnlargedPlayer(null)}>
          <div className="lightboxContent">
            <PlayerAvatar
              photo={enlargedPlayer.photo}
              size={220}
              alt={enlargedPlayer.name}
              className="avatarLarge"
            />
            <div className="lightboxName">{enlargedPlayer.name}</div>
          </div>
        </div>
      )}

      {excludedNotice && (
        <div className="modalOverlay" onClick={() => setExcludedNotice(null)}>
          <div className="modalBox" onClick={(e) => e.stopPropagation()}>
            <div className="modalHeaderRow">
              <h3>Jogadores excluídos</h3>
              <button className="modalCloseBtn" aria-label="Fechar" onClick={() => setExcludedNotice(null)}>
                ×
              </button>
            </div>
            <p className="hint">
              Havia mais de {MAX_CONVOCADOS} convocados — ficaram de fora por terem menos jogos (em
              caso de empate, desempata o score, depois golos/assistências/MVPs):
            </p>
            <ul className="excludedList">
              {excludedNotice.names.map((name, i) => (
                <li key={i}>{name}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

function GameCard(props) {
  const {
    game: g,
    isAdmin,
    open,
      onToggleOpen,
      players,
      activePlayers,
      playerName,
      rankingMap,
      onToggleConvocado,
      onUpdateLabel,
      onUpdateDate,
      onGerarEquipas,
      onSwap,
      onGoToResultado,
      onSetScore,
      onSetStat,
      votingAs,
      voteChoice,
      setVotingAs,
      setVoteChoice,
      onSubmitVote,
      onAddSpectator,
      onRemoveSpectator,
      onOpenVoting,
      onFinalize,
      onReopen,
      confirmRemoveId,
      setConfirmRemoveId,
      onRemoveGame,
      gkWarning,
    } = props;

    const [selectedSwap, setSelectedSwap] = useState(null);
    const [addingSpectator, setAddingSpectator] = useState(false);
    const [resultWarning, setResultWarning] = useState(null);

    const spectators = g.spectators || [];
    const eligibleSpectators = activePlayers.filter(
      (p) => !g.convocados.includes(p.id) && !spectators.includes(p.id)
    );

    const statusLabel = {
      setup: "convocatória",
      equipas: "equipas definidas",
      jogo: "a decorrer",
      votacao: "votação aberta",
      finalizado: "finalizado",
    }[g.status];

    const mvpTally = {};
    g.mvpVotes.forEach((v) => {
      mvpTally[v.votedForId] = (mvpTally[v.votedForId] || 0) + 1;
    });
    const mvpWinners = computeMvpWinners(g);
    const maxVotes = mvpWinners.length ? mvpTally[mvpWinners[0]] : 0;
    const votingLocked =
      g.status === "votacao" && g.votingDeadline && new Date(g.votingDeadline).getTime() <= Date.now();

    function handlePlayerTap(pid) {
      if (g.status !== "equipas" || !isAdmin) return;
      if (!selectedSwap) {
        setSelectedSwap(pid);
        return;
      }
      if (selectedSwap === pid) {
        setSelectedSwap(null);
        return;
      }
      onSwap(selectedSwap, pid);
      setSelectedSwap(null);
    }

    // Verifica se golos/assistências batem certo com o resultado antes de
    // abrir a votação — só avisa, nunca bloqueia (podem ser golos próprios,
    // ou alguém esqueceu-se de apontar a estatística).
    function sumStat(teamIds, field) {
      return teamIds.reduce((s, pid) => s + Number((g.stats[pid] && g.stats[pid][field]) || 0), 0);
    }

    function handleConfirmResultado() {
      const scoreA = Number(g.score.a) || 0;
      const scoreB = Number(g.score.b) || 0;
      const goalsA = sumStat(g.teamA, "goals");
      const goalsB = sumStat(g.teamB, "goals");
      const assistsA = sumStat(g.teamA, "assists");
      const assistsB = sumStat(g.teamB, "assists");

      const looksSwapped =
        scoreA !== scoreB && goalsA !== goalsB && Math.sign(goalsA - goalsB) !== Math.sign(scoreA - scoreB);
      const doesntAddUp = goalsA !== scoreA || goalsB !== scoreB || assistsA !== scoreA || assistsB !== scoreB;
      // Impossível: golos/assists de uma equipa não podem exceder o resultado dela — bloqueia sempre.
      const impossibleStats = goalsA > scoreA || assistsA > scoreA || goalsB > scoreB || assistsB > scoreB;

      if (impossibleStats) {
        setResultWarning({
          text: funnyWarning("Golos ou assists dos players é maior do que o que é possível."),
          blocking: true,
        });
      } else if (looksSwapped) {
        setResultWarning({ text: funnyWarning("Provavelmente meteste o resultado ao contrário!!!!"), blocking: false });
      } else if (doesntAddUp) {
        setResultWarning({
          text: funnyWarning("Falta apontar golos ou assists de pelo menos uma equipa"),
          blocking: false,
        });
      } else {
        onOpenVoting();
      }
    }

    return (
      <li className="gameCard" id={"game-" + g.id}>
        <div className="gameCardHeader" onClick={onToggleOpen}>
          <div>
            <strong>{g.label || formatDatePT(g.date)}</strong>{" "}
            <span className="gameDate">{formatDatePT(g.date)}</span>
          </div>
          <div className="gameStatusRow">
            <span className={"statusPill status-" + g.status}>{statusLabel}</span>
            <span className="chevron">{open ? "▾" : "▸"}</span>
          </div>
        </div>

        {open && (
          <div className="gameCardBody" onClick={(e) => e.stopPropagation()}>
            {isAdmin && (
              <div className="fieldRow">
                <LocalTextInput
                  className="input"
                  value={g.label}
                  onCommit={onUpdateLabel}
                  placeholder="Nome do jogo (por defeito é a data)"
                />
                <LocalTextInput className="input" type="date" value={g.date} onCommit={onUpdateDate} />
              </div>
            )}

            {g.status === "setup" && (
              <>
                <h3>Convocatória</h3>
                <ul className="convocaList">
                  {activePlayers.map((p) => (
                    <li key={p.id}>
                      <label className="checkboxLabel">
                        <input
                          type="checkbox"
                          checked={g.convocados.includes(p.id)}
                          disabled={!isAdmin}
                          onChange={() => onToggleConvocado(p.id)}
                        />
                        <PlayerAvatar photo={p.photo} size={24} alt={p.name} />
                        {p.name}
                        {p.isGK && <span className="tagGK">GR</span>}
                        {p.isInjured && <span className="tagInjured" title="Lesionado">✚</span>}
                      </label>
                    </li>
                  ))}
                  {activePlayers.length === 0 && <p className="emptyState">Adiciona jogadores primeiro.</p>}
                </ul>
                {gkWarning && <p className="warningText">{gkWarning}</p>}
                {isAdmin && (
                  <button
                    className="btn btnPrimary"
                    disabled={g.convocados.length < 2}
                    onClick={onGerarEquipas}
                  >
                    Gerar equipas equilibradas
                  </button>
                )}
              </>
            )}

            {(g.status === "equipas" || g.status === "jogo" || g.status === "votacao" || g.status === "finalizado") && (
              <>
                <h3>Equipas</h3>
                <div className="teamsRow">
                  <TeamColumn
                    label="Pretos"
                    accent="teamA"
                    ids={g.teamA}
                    playerName={playerName}
                    players={players}
                    rankingMap={rankingMap}
                    editable={g.status === "equipas" && isAdmin}
                    selectedSwap={selectedSwap}
                    onTapPlayer={handlePlayerTap}
                    onSwap={onSwap}
                  />
                  <TeamColumn
                    label="Brancos"
                    accent="teamB"
                    ids={g.teamB}
                    playerName={playerName}
                    players={players}
                    rankingMap={rankingMap}
                    editable={g.status === "equipas" && isAdmin}
                    selectedSwap={selectedSwap}
                    onTapPlayer={handlePlayerTap}
                    onSwap={onSwap}
                  />
                </div>
                {g.status === "equipas" && isAdmin && (
                  <button className="btn btnPrimary" onClick={onGoToResultado}>
                    Registar resultado
                  </button>
                )}
              </>
            )}

            {(g.status === "jogo" || g.status === "votacao" || g.status === "finalizado") && (
              <>
                <h3>Resultado</h3>
                <div className="scoreRow">
                  <span className="scoreTeamLabel teamA">Pretos</span>
                  <LocalNumberInput
                    className="input scoreInput"
                    min="0"
                    disabled={g.status !== "jogo" || !isAdmin}
                    value={g.score.a}
                    onCommit={(v) => onSetScore("a", v)}
                  />
                  <span className="scoreDash">—</span>
                  <LocalNumberInput
                    className="input scoreInput"
                    min="0"
                    disabled={g.status !== "jogo" || !isAdmin}
                    value={g.score.b}
                    onCommit={(v) => onSetScore("b", v)}
                  />
                  <span className="scoreTeamLabel teamB">Brancos</span>
                </div>

                <h3>Golos e assistências</h3>
                <div className="tableWrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Jogador</th>
                        <th>Golos</th>
                        <th>Assistências</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.convocados.map((pid) => (
                        <tr key={pid}>
                          <td>
                            <span className="nameWithAvatar">
                              <PlayerAvatar
                                photo={(players.find((x) => x.id === pid) || {}).photo}
                                size={22}
                                alt={playerName(pid)}
                              />
                              {playerName(pid)}
                            </span>
                          </td>
                          <td>
                            <LocalNumberInput
                              className="input statInput"
                              min="0"
                              disabled={g.status !== "jogo" || !isAdmin}
                              value={(g.stats[pid] && g.stats[pid].goals) || 0}
                              onCommit={(v) => onSetStat(pid, "goals", v)}
                            />
                          </td>
                          <td>
                            <LocalNumberInput
                              className="input statInput"
                              min="0"
                              disabled={g.status !== "jogo" || !isAdmin}
                              value={(g.stats[pid] && g.stats[pid].assists) || 0}
                              onCommit={(v) => onSetStat(pid, "assists", v)}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {g.status === "jogo" && isAdmin && (
                  <button className="btn btnPrimary" onClick={handleConfirmResultado}>
                    Confirmar resultado e abrir votação MVP (24h)
                  </button>
                )}

                {(g.status === "votacao" || g.status === "finalizado") && (
                  <>
                    <h3>Votação MVP</h3>
                    {g.status === "votacao" && (
                      <p className="votingTimer">
                        {votingLocked
                          ? "Prazo terminado — a fechar a votação…"
                          : `Aberta até ${formatDateTimePT(g.votingDeadline)} · ${formatRemaining(g.votingDeadline)}`}
                      </p>
                    )}

                    {g.status === "finalizado" ? (
                      <>
                        <p className="mvpResult">
                          {mvpWinners.length === 0
                            ? "Sem votos registados."
                            : mvpWinners.length === 1
                            ? `MVP: ${playerName(mvpWinners[0])} (${maxVotes} ${maxVotes === 1 ? "voto" : "votos"})`
                            : `MVP partilhado: ${mvpWinners.map(playerName).join(", ")} (${maxVotes} votos cada, mesmo após desempate)`}
                        </p>
                        {Object.keys(mvpTally).filter((pid) => !mvpWinners.includes(pid)).length > 0 && (
                          <ul className="otherVotesList">
                            {Object.entries(mvpTally)
                              .filter(([pid]) => !mvpWinners.includes(pid))
                              .sort((a, b) => b[1] - a[1])
                              .map(([pid, count]) => (
                                <li key={pid}>
                                  {playerName(pid)} — {count} {count === 1 ? "voto" : "votos"}
                                </li>
                              ))}
                          </ul>
                        )}
                      </>
                    ) : (
                      <>
                        <ul className="voteList">
                          {g.convocados.map((pid) => {
                            const voted = g.mvpVotes.some((v) => v.voterId === pid);
                            return (
                              <li key={pid} className="voteRow">
                                <span className="nameWithAvatar">
                                  <PlayerAvatar
                                    photo={(players.find((x) => x.id === pid) || {}).photo}
                                    size={22}
                                    alt={playerName(pid)}
                                  />
                                  {playerName(pid)}
                                </span>
                                {voted ? (
                                  <span className="votedTag">✔ votou</span>
                                ) : votingAs === pid ? (
                                  <span className="voteFormInline">
                                    <select
                                      className="input"
                                      value={voteChoice || ""}
                                      onChange={(e) => setVoteChoice(e.target.value)}
                                    >
                                      <option value="">Escolhe o MVP…</option>
                                      {g.convocados
                                        .filter((otherId) => otherId !== pid)
                                        .map((otherId) => (
                                          <option key={otherId} value={otherId}>
                                            {playerName(otherId)}
                                          </option>
                                        ))}
                                    </select>
                                    <button
                                      className="btn btnPrimary"
                                      disabled={!voteChoice}
                                      onClick={() => onSubmitVote(pid, voteChoice)}
                                    >
                                      Confirmar
                                    </button>
                                    <button
                                      className="btn btnGhost"
                                      onClick={() => {
                                        setVotingAs(null);
                                        setVoteChoice(null);
                                      }}
                                    >
                                      Cancelar
                                    </button>
                                  </span>
                                ) : (
                                  <button
                                    className="btn btnGhost"
                                    onClick={() => {
                                      setVotingAs(pid);
                                      setVoteChoice(null);
                                    }}
                                  >
                                    Votar
                                  </button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                        <p className="hint">
                          {g.mvpVotes.length} de {g.convocados.length + spectators.length} já votaram.
                        </p>

                        <div className="spectatorsSection">
                          <h4 className="spectatorsTitle">Espectadores</h4>
                          {spectators.length > 0 && (
                            <ul className="voteList">
                              {spectators.map((pid) => {
                                const voted = g.mvpVotes.some((v) => v.voterId === pid);
                                return (
                                  <li key={pid} className="voteRow">
                                    <span className="nameWithAvatar">
                                      <PlayerAvatar
                                        photo={(players.find((x) => x.id === pid) || {}).photo}
                                        size={22}
                                        alt={playerName(pid)}
                                      />
                                      {playerName(pid)}
                                      <span className="tagSpectator">espectador</span>
                                    </span>
                                    <span className="spectatorRowActions">
                                      {voted ? (
                                        <span className="votedTag">✔ votou</span>
                                      ) : votingAs === pid ? (
                                        <span className="voteFormInline">
                                          <select
                                            className="input"
                                            value={voteChoice || ""}
                                            onChange={(e) => setVoteChoice(e.target.value)}
                                          >
                                            <option value="">Escolhe o MVP…</option>
                                            {g.convocados.map((otherId) => (
                                              <option key={otherId} value={otherId}>
                                                {playerName(otherId)}
                                              </option>
                                            ))}
                                          </select>
                                          <button
                                            className="btn btnPrimary"
                                            disabled={!voteChoice}
                                            onClick={() => onSubmitVote(pid, voteChoice)}
                                          >
                                            Confirmar
                                          </button>
                                          <button
                                            className="btn btnGhost"
                                            onClick={() => {
                                              setVotingAs(null);
                                              setVoteChoice(null);
                                            }}
                                          >
                                            Cancelar
                                          </button>
                                        </span>
                                      ) : (
                                        <button
                                          className="btn btnGhost"
                                          onClick={() => {
                                            setVotingAs(pid);
                                            setVoteChoice(null);
                                          }}
                                        >
                                          Votar
                                        </button>
                                      )}
                                      {isAdmin && (
                                        <button
                                          className="btn btnGhost btnTiny removeSpectatorBtn"
                                          onClick={() => onRemoveSpectator(pid)}
                                        >
                                          Remover
                                        </button>
                                      )}
                                    </span>
                                  </li>
                                );
                              })}
                            </ul>
                          )}

                          {addingSpectator ? (
                            <div className="addSpectatorPanel">
                              {eligibleSpectators.length === 0 ? (
                                <p className="hint">Não há mais jogadores para adicionar como espectadores.</p>
                              ) : (
                                <ul className="addSpectatorList">
                                  {eligibleSpectators.map((p) => (
                                    <li key={p.id}>
                                      <span className="nameWithAvatar">
                                        <PlayerAvatar photo={p.photo} size={22} alt={p.name} />
                                        {p.name}
                                      </span>
                                      <button className="btn btnGhost" onClick={() => onAddSpectator(p.id)}>
                                        + Adicionar
                                      </button>
                                    </li>
                                  ))}
                                </ul>
                              )}
                              <button className="btn btnGhost" onClick={() => setAddingSpectator(false)}>
                                Fechar
                              </button>
                            </div>
                          ) : (
                            <button
                              className="btn btnGhost btnBlock addSpectatorBtn"
                              onClick={() => setAddingSpectator(true)}
                            >
                              + Adicionar espectador
                            </button>
                          )}
                        </div>
                      </>
                    )}
                  </>
                )}

                {(g.status === "votacao" || g.status === "finalizado") && isAdmin && (
                  <div className="gameFooterActions">
                    {g.status === "votacao" && (
                      <div className="footerActionRow">
                        <div className="footerActionInfo">
                          <strong>Terminar votação agora</strong>
                        </div>
                        <button className="btn btnGhost" onClick={onFinalize}>
                          Terminar votação
                        </button>
                      </div>
                    )}
                    <div className="footerActionRow">
                      <div className="footerActionInfo">
                        <strong>Reabrir jogo</strong>
                      </div>
                      <button className="btn btnGhost" onClick={onReopen}>
                        Reabrir para corrigir resultado
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {isAdmin && (
              <div className="dangerZone">
                {confirmRemoveId === g.id ? (
                  <>
                    <span>Apagar este jogo?</span>
                    <button className="btn btnDanger" onClick={onRemoveGame}>
                      Confirmar
                    </button>
                    <button className="btn btnGhost" onClick={() => setConfirmRemoveId(null)}>
                      Cancelar
                    </button>
                  </>
                ) : (
                  <button className="btn btnGhost" onClick={() => setConfirmRemoveId(g.id)}>
                    Apagar jogo
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {resultWarning && (
          <div className="modalOverlay" onClick={() => setResultWarning(null)}>
            <div className="modalBox" onClick={(e) => e.stopPropagation()}>
              <h3>Confirma o resultado?</h3>
              <p className="warningText">{resultWarning.text}</p>
              <div className="modalActionsRow">
                <button className="btn btnGhost" onClick={() => setResultWarning(null)}>
                  {resultWarning.blocking ? "Rever resultado" : "Corrigir"}
                </button>
                {!resultWarning.blocking && (
                  <button
                    className="btn btnPrimary"
                    onClick={() => {
                      setResultWarning(null);
                      onOpenVoting();
                    }}
                  >
                    Continuar mesmo assim
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </li>
    );
  }

  function TeamColumn({ label, accent, ids, playerName, players, rankingMap, editable, selectedSwap, onTapPlayer, onSwap }) {
    const totalValue = ids.reduce((s, pid) => s + marketValue(balancingScore(pid, rankingMap)), 0);

    return (
      <div className={"teamCol " + accent}>
        <div className="teamColHeader">
          {label}
          <span className="teamAvg">{formatMarketValue(totalValue)}</span>
        </div>
        <ul className="teamPlayerList">
          {ids.map((pid) => {
            const p = players.find((x) => x.id === pid);
            const selected = selectedSwap === pid;
            return (
              <li
                key={pid}
                className={"teamPlayerRow" + (editable ? " teamPlayerEditable" : "") + (selected ? " teamPlayerSelected" : "")}
                draggable={editable}
                onDragStart={(e) => e.dataTransfer.setData("text/plain", pid)}
                onDragOver={(e) => editable && e.preventDefault()}
                onDrop={(e) => {
                  if (!editable) return;
                  e.preventDefault();
                  const draggedId = e.dataTransfer.getData("text/plain");
                  if (draggedId && draggedId !== pid) onSwap(draggedId, pid);
                }}
                onClick={() => onTapPlayer(pid)}
              >
                <span className="teamPlayerInfo">
                  <PlayerAvatar photo={p && p.photo} size={22} alt={playerName(pid)} />
                  <span className="teamPlayerName">{playerName(pid)}</span>
                  {p && p.isGK && <span className="tagGK">GR</span>}
                </span>
                {editable && <span className="dragHandle">⠿</span>}
              </li>
            );
          })}
          {ids.length === 0 && <li className="emptyState">—</li>}
        </ul>
      </div>
    );
  }

const styles = `
@import url('https://fonts.googleapis.com/css2?family=Bebas+Neue&family=Inter:wght@400;500;600;700&display=swap');

* { box-sizing: border-box; }

/* Sem isto, a margem/fundo branco por omissão do browser aparece à volta
   do .app — mal se nota no desktop mas fica muito visível em mobile. */
html, body {
  margin: 0;
  padding: 0;
  background: #14211D;
}

.app {
  font-family: 'Inter', sans-serif;
  background: #14211D;
  color: #F2EFE4;
  min-height: 100vh;
  padding: 0 0 3rem 0;
}

.loadingScreen {
  padding: 4rem 1.5rem;
  text-align: center;
  color: #B7C4BB;
  font-size: 1.1rem;
}

.header {
  padding: 2rem 1.5rem 1rem 1.5rem;
  border-bottom: 1px solid #2A3831;
  position: relative;
}

.headerIcons {
  position: absolute;
  top: 0.75rem;
  right: 0.75rem;
  display: flex;
  align-items: center;
  gap: 0.15rem;
}

.headerIconBtn {
  background: none;
  border: none;
  color: #93A399;
  font-size: 1.6rem;
  line-height: 1;
  padding: 0.35rem 0.5rem;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
}
.headerIconBtn:hover { color: #E8A33D; }
.headerIconActive { color: #E8A33D; }
.tagRole {
  margin-left: 0.5rem;
  padding: 0.05rem 0.45rem;
  border: 1px solid #E8A33D;
  border-radius: 999px;
  color: #E8A33D;
  font-size: 0.7rem;
  font-weight: 700;
}
.pinInput { width: 8rem; flex: 0 0 auto; }

.headerBackBtn {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  margin: -0.75rem 0 0.75rem 0;
  padding: 0.55rem 1.1rem;
  background: #E8A33D;
  color: #14211D;
  border: none;
  border-radius: 999px;
  font-family: 'Inter', sans-serif;
  font-size: 1rem;
  font-weight: 700;
  cursor: pointer;
  position: relative;
  z-index: 5;
}
.headerBackBtn:hover { background: #F2B85A; }

.wordmark {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 2.6rem;
  letter-spacing: 0.02em;
  color: #E8A33D;
  line-height: 1.05;
}

.nav {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
  padding: 0.75rem 1.5rem;
  border-bottom: 1px solid #2A3831;
  position: sticky;
  top: 0;
  background: #14211D;
  z-index: 10;
}

.navBtn {
  background: none;
  border: none;
  color: #93A399;
  font-family: 'Inter', sans-serif;
  font-size: 0.95rem;
  font-weight: 600;
  padding: 0.5rem 0.75rem;
  cursor: pointer;
  border-bottom: 2px solid transparent;
}

.navBtn:hover { color: #F2EFE4; }

.navBtnActive {
  color: #E8A33D;
  border-bottom: 2px solid #E8A33D;
}

.errorBar {
  background: #4A2420;
  color: #F0BDB2;
  padding: 0.6rem 1.5rem;
  font-size: 0.9rem;
}

.main {
  padding: 1.5rem;
  max-width: 900px;
  margin: 0 auto;
}

.panel h2 {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1.6rem;
  letter-spacing: 0.03em;
  color: #F2EFE4;
  margin: 0 0 0.75rem 0;
}

.panel h3 {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1.15rem;
  letter-spacing: 0.02em;
  color: #D8CFB8;
  margin: 1.25rem 0 0.5rem 0;
}

.card {
  background: #1C2A24;
  border: 1px solid #2A3831;
  border-radius: 6px;
  padding: 1.25rem;
  margin-bottom: 1.25rem;
}

.cardHeaderRow {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
  margin-bottom: 0.75rem;
  flex-wrap: wrap;
}

.fieldRow {
  display: flex;
  gap: 0.6rem;
  flex-wrap: wrap;
  align-items: center;
}

.fieldGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 0.75rem;
  margin-bottom: 1rem;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
}

.field label {
  font-size: 0.8rem;
  color: #93A399;
}

.input {
  background: #14211D;
  border: 1px solid #354A40;
  color: #F2EFE4;
  border-radius: 4px;
  padding: 0.5rem 0.6rem;
  font-family: 'Inter', sans-serif;
  font-size: 0.9rem;
}

.input:focus {
  outline: 2px solid #E8A33D;
  outline-offset: 1px;
}

.checkboxLabel {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.9rem;
  color: #D8CFB8;
}

.btn {
  border: 1px solid transparent;
  border-radius: 4px;
  padding: 0.5rem 0.9rem;
  font-family: 'Inter', sans-serif;
  font-weight: 600;
  font-size: 0.85rem;
  cursor: pointer;
}

.btn:disabled { opacity: 0.4; cursor: not-allowed; }

.btnPrimary {
  background: #E8A33D;
  color: #14211D;
}

.btnPrimary:hover:not(:disabled) { background: #F2B457; }

.btnGhost {
  background: transparent;
  border: 1px solid #354A40;
  color: #D8CFB8;
}

.btnGhost:hover { border-color: #E8A33D; color: #E8A33D; }

.btnDanger {
  background: #B24C3D;
  color: #F2EFE4;
}

.btnTiny { padding: 0.25rem 0.5rem; font-size: 0.75rem; }

.playerList, .convocaList, .voteList, .teamPlayerList, .gameList {
  list-style: none;
  padding: 0;
  margin: 0;
}

.playerRow {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.6rem 0;
  border-bottom: 1px dashed #2A3831;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.playerInactive { opacity: 0.5; }

.playerInfo { display: flex; align-items: center; gap: 0.6rem; flex: 1; min-width: 0; }

.playerName { display: flex; align-items: center; gap: 0.4rem; min-width: 0; }

.playerNameText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.playerActions { display: flex; gap: 0.4rem; flex-wrap: wrap; }

/* Em ecrãs estreitos força sempre o mesmo layout de 2 linhas (foto+nome,
   depois ações) em vez de às vezes 1 linha às vezes 2 consoante o tamanho
   do nome — isso é o que estava a deixar a lista com alturas inconsistentes. */
@media (max-width: 680px) {
  .playerInfo { flex: 1 1 100%; }
  .playerActions { flex: 1 1 100%; justify-content: flex-end; }
}

.avatar {
  border-radius: 50%;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: #24352C;
  color: #4C5D53;
  flex-shrink: 0;
}

.avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }

.avatarPicker { cursor: pointer; display: inline-flex; }

.avatarPickerInput { display: none; }

.avatarBtn {
  background: none;
  border: none;
  padding: 0;
  margin: 0;
  cursor: pointer;
  display: inline-flex;
  border-radius: 50%;
}

.avatarCell { width: 1%; }

.nameWithAvatar { display: inline-flex; align-items: center; gap: 0.4rem; }

.lightboxOverlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 15, 13, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
  cursor: pointer;
  padding: 2rem;
}

.lightboxContent {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.75rem;
}

.avatarLarge { box-shadow: 0 0 0 4px rgba(232, 163, 61, 0.35); }

.lightboxName {
  color: #F2EFE4;
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1.4rem;
  letter-spacing: 0.02em;
}

.modalOverlay {
  position: fixed;
  inset: 0;
  background: rgba(10, 15, 13, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
  padding: 1.5rem;
}

.modalBox {
  background: #15201C;
  border: 1px solid rgba(242, 239, 228, 0.15);
  border-radius: 10px;
  padding: 1.25rem 1.5rem;
  max-width: 360px;
  width: 100%;
}

.modalHeaderRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
}

.modalHeaderRow h3 {
  margin: 0;
}

.modalCloseBtn {
  background: none;
  border: none;
  color: #F2EFE4;
  font-size: 1.5rem;
  line-height: 1;
  cursor: pointer;
  padding: 0 0.25rem;
}

.excludedList {
  margin: 0.75rem 0 0;
  padding-left: 1.2rem;
}

.excludedList li {
  margin-bottom: 0.3rem;
}

.modalActionsRow {
  display: flex;
  justify-content: flex-end;
  gap: 0.6rem;
  margin-top: 1rem;
}

.tagGK {
  background: #2E8B87;
  color: #F2EFE4;
  font-size: 0.65rem;
  font-weight: 700;
  padding: 0.1rem 0.4rem;
  border-radius: 3px;
  margin-left: 0.3rem;
}

.tagInjured {
  color: #E24C4C;
  font-weight: 700;
  margin-left: 0.3rem;
}

.formRow { display: inline-flex; align-items: center; gap: 0.25rem; }
.formLabel { color: #93A399; font-size: 0.72rem; margin-right: 0.2rem; }
.formBox {
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 3px;
  font-family: 'Inter', sans-serif;
  font-size: 0.68rem;
  font-weight: 700;
  line-height: 18px;
  text-align: center;
  cursor: pointer;
}
.formBox:hover { filter: brightness(1.15); }
.formWin { background: #2E9B5A; color: #fff; }
.formDraw { background: #E8C23D; color: #2A2200; }
.formLoss { background: #D6483F; color: #fff; }
.rankingCardForm { margin-top: 0.45rem; }

.gameCard { scroll-margin-top: 4rem; }

.btnToggleActive { border-color: #E8A33D; color: #E8A33D; }
.awardsYearRow { display: flex; align-items: center; gap: 0.75rem; margin: 0.9rem 0 0.2rem; }
.awardsYear { font-family: 'Bebas Neue', sans-serif; font-size: 1.5rem; color: #F2EFE4; min-width: 3.5rem; text-align: center; }
.monthGrid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 0.4rem; margin-top: 0.6rem; }
.monthBtn {
  background: #14211D;
  border: 1px solid #2A3831;
  color: #F2EFE4;
  border-radius: 4px;
  padding: 0.5rem 0;
  font-family: 'Inter', sans-serif;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
}
.monthBtn:hover { border-color: #E8A33D; }
.monthBtnEmpty { color: #6E7D73; }
.monthBtnActive { background: #E8A33D; border-color: #E8A33D; color: #14211D; }
@media (max-width: 480px) { .monthGrid { grid-template-columns: repeat(4, 1fr); } }

.awardsGrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.9rem; }
.awardCard { background: #1C2A24; border: 1px solid #2A3831; border-radius: 6px; padding: 1rem; }
.awardTitle { font-family: 'Bebas Neue', sans-serif; font-size: 1.25rem; letter-spacing: 0.03em; color: #E8A33D; }
.awardSub { color: #93A399; font-size: 0.75rem; margin-bottom: 0.6rem; }
.awardList { list-style: none; margin: 0; padding: 0; }
.awardRow { display: flex; align-items: center; gap: 0.5rem; padding: 0.4rem 0; border-top: 1px dashed #2A3831; color: #B7C4BB; font-size: 0.85rem; }
.awardRow:first-child { border-top: none; }
.awardRowWinner { color: #F2EFE4; font-weight: 600; font-size: 1rem; }
.awardPos { width: 1.2rem; text-align: center; color: #6E7D73; flex-shrink: 0; }
.awardRowWinner .awardPos { color: #E8A33D; }
.awardName { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.awardDetail { color: #93A399; font-size: 0.7rem; font-weight: 400; }
.awardValue { font-family: 'Bebas Neue', sans-serif; font-size: 1.15rem; color: #E8A33D; white-space: nowrap; }

.streakCardHead { display: flex; align-items: center; gap: 0.75rem; margin-bottom: 0.4rem; }
.streakCardEmoji { font-size: 2.2rem; line-height: 1; }
.streakCardBadgeName { color: #F2EFE4; font-size: 0.85rem; font-weight: 700; }
.allTimeLabel { margin-top: 0.8rem; }
.streakBadge {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  margin-left: 0.35rem;
  padding: 0.1rem 0.45rem;
  background: #1F2F29;
  border: 1px solid #E8A33D;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 700;
  color: #F2EFE4;
  vertical-align: middle;
  white-space: nowrap;
}
.streakBadgeEmoji { font-size: 1rem; line-height: 1; }
.streakBadge-average { border-color: #93A399; }
.streakBadge-gold {
  border: 2px solid #FFD54A;
  box-shadow: 0 0 6px rgba(255, 213, 74, 0.55);
}
.rankingCardBadges { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.45rem; }
.rankingCardBadges .streakBadge { margin-left: 0; }
.streakBlock { padding: 0.5rem 0; border-top: 1px dashed #2A3831; }
.streakLabel { color: #93A399; font-size: 0.72rem; margin-bottom: 0.3rem; }
.streakRow { display: flex; align-items: center; gap: 0.75rem; }
.streakValue { font-family: 'Bebas Neue', sans-serif; font-size: 2rem; color: #E8A33D; line-height: 1; min-width: 2rem; text-align: center; }
.streakHolders { display: flex; flex-direction: column; gap: 0.3rem; color: #F2EFE4; font-size: 0.95rem; font-weight: 600; }
.streakHolder { display: flex; align-items: center; gap: 0.5rem; }
.streakEmpty { color: #6E7D73; }

.tagInactive {
  background: #354A40;
  color: #93A399;
  font-size: 0.65rem;
  padding: 0.1rem 0.4rem;
  border-radius: 3px;
  margin-left: 0.3rem;
}

.emptyState { color: #6E7D73; font-style: italic; padding: 0.5rem 0; }

.hint { color: #6E7D73; font-size: 0.82rem; margin-top: 0.5rem; }

.warningText { color: #E8A33D; font-size: 0.85rem; font-weight: 600; margin-top: 0.4rem; }

.gameCard {
  background: #1C2A24;
  border: 1px solid #2A3831;
  border-radius: 6px;
  margin-bottom: 0.75rem;
  overflow: hidden;
}

.gameCardHeader {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.9rem 1.1rem;
  cursor: pointer;
}

.gameDate { color: #93A399; font-size: 0.85rem; margin-left: 0.5rem; }

.gameStatusRow { display: flex; align-items: center; gap: 0.6rem; }

.statusPill {
  font-size: 0.72rem;
  font-weight: 700;
  padding: 0.2rem 0.55rem;
  border-radius: 999px;
  text-transform: lowercase;
}

.status-setup { background: #354A40; color: #D8CFB8; }
.status-equipas { background: #3A4A66; color: #C9D6F0; }
.status-jogo { background: #6B5423; color: #F2C97D; }
.status-finalizado { background: #2E5138; color: #9AD6AE; }

.chevron { color: #93A399; }

.gameCardBody {
  padding: 0 1.1rem 1.1rem 1.1rem;
  border-top: 1px solid #2A3831;
}

.teamsRow {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 0.75rem;
}

.teamCol {
  border-radius: 4px;
  padding: 0.75rem;
  border: 1px solid #2A3831;
}

.teamCol.teamA { border-left: 3px solid #E8A33D; }
.teamCol.teamB { border-left: 3px solid #2E8B87; }

.teamColHeader {
  font-weight: 700;
  margin-bottom: 0.5rem;
  font-size: 0.85rem;
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}

.teamAvg { font-weight: 400; color: #93A399; font-size: 0.75rem; }

.teamPlayerRow {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.3rem 0;
  font-size: 0.88rem;
}

.teamPlayerInfo { display: flex; align-items: center; gap: 0.4rem; min-width: 0; }

.teamPlayerName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.teamPlayerEditable {
  cursor: pointer;
  border-radius: 4px;
  padding: 0.3rem 0.4rem;
  margin: 0.1rem 0;
}

.teamPlayerEditable:hover { background: #24352C; }

.teamPlayerSelected {
  background: #3A4A2C;
  outline: 1px dashed #E8A33D;
}

.dragHandle { color: #4C5D53; font-size: 0.9rem; cursor: grab; }

.scoreRow {
  display: flex;
  align-items: center;
  gap: 0.6rem;
  margin-bottom: 0.5rem;
}

.scoreInput { width: 60px; text-align: center; font-family: 'Bebas Neue', sans-serif; font-size: 1.2rem; }

.scoreDash { color: #93A399; }

.scoreTeamLabel { font-size: 0.8rem; font-weight: 700; }
.scoreTeamLabel.teamA { color: #E8A33D; }
.scoreTeamLabel.teamB { color: #2E8B87; }

.statInput { width: 55px; }

.tableWrap {
  overflow-x: auto;
  /* Sombras nas bordas esquerda/direita indicam que há mais colunas para lá
     da área visível; desaparecem sozinhas quando já não há mais para
     deslizar nesse sentido (truque com background-attachment local/scroll). */
  background:
    linear-gradient(to right, #14211D 30%, rgba(20, 33, 29, 0)),
    linear-gradient(to right, rgba(20, 33, 29, 0), #14211D 70%) 100% 0,
    radial-gradient(farthest-side at 0 50%, rgba(0, 0, 0, 0.45), rgba(0, 0, 0, 0)),
    radial-gradient(farthest-side at 100% 50%, rgba(0, 0, 0, 0.45), rgba(0, 0, 0, 0)) 100% 0;
  background-repeat: no-repeat;
  background-color: #14211D;
  background-size: 30px 100%, 30px 100%, 12px 100%, 12px 100%;
  background-attachment: local, local, scroll, scroll;
}

/* Modo "frozen" (RANKING_MOBILE_LAYOUT): em ecrãs pequenos fixa #, foto e
   nome à esquerda enquanto o resto da tabela desliza por baixo — como as
   larguras das 3 primeiras colunas são fixas dá para calcular o left de
   cada uma sem precisar de JS. */
@media (max-width: 680px) {
  .table.rankingFrozen th:nth-child(1),
  .table.rankingFrozen td:nth-child(1) {
    position: sticky;
    left: 0;
    z-index: 2;
    background: #14211D;
    width: 24px;
  }
  .table.rankingFrozen th:nth-child(2),
  .table.rankingFrozen td:nth-child(2) {
    position: sticky;
    left: 24px;
    z-index: 2;
    background: #14211D;
    width: 44px;
  }
  .table.rankingFrozen th:nth-child(3),
  .table.rankingFrozen td:nth-child(3) {
    position: sticky;
    left: 68px;
    z-index: 2;
    background: #14211D;
    box-shadow: 6px 0 8px -6px rgba(0, 0, 0, 0.5);
  }
}

/* Nome do jogador encolhe para 3 letras enquanto a tabela "rankingFrozen" é
   deslizada para a direita, para não ocupar metade do ecrã em mobile. */
.rankingNameCell {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: max-width 0.15s ease;
}

.rankingNameCellCompressed {
  max-width: 2.4rem;
  text-transform: uppercase;
}

/* Modo "cards" (RANKING_MOBILE_LAYOUT): em ecrãs pequenos a tabela some e
   entra uma lista de cartões empilhados, sem scroll horizontal nenhum. */
.rankingCards { display: none; list-style: none; margin: 0.5rem 0 0 0; padding: 0; flex-direction: column; gap: 0.5rem; }

@media (max-width: 680px) {
  .rankingCards { display: flex; }
  .tableWrapCardsMode { display: none; }
}

.rankingCard {
  background: #1C2A24;
  border: 1px solid #2A3831;
  border-radius: 6px;
  padding: 0.6rem 0.75rem;
}

.rankingCardHeader { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }

.rankingCardPos { color: #93A399; font-family: 'Bebas Neue', sans-serif; font-size: 1.1rem; width: 1.6rem; flex-shrink: 0; }

.rankingCardHeader .avatarBtn { flex-shrink: 0; }

/* Cresce para ocupar o espaço livre na linha do nome, mas não encolhe abaixo de
   min-width — abaixo disso a linha quebra e os destaques (rankingCardHighlights)
   passam para a linha seguinte, em vez de sobrepor o nome. */
.rankingCardName { flex: 1 1 auto; min-width: 6rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }

.rankingCardHighlights { display: flex; gap: 0.9rem; margin-left: auto; justify-content: flex-end; }

.rankingCardHighlight { display: flex; flex-direction: column; align-items: flex-end; }

.rankingCardHighlightLabel { font-size: 0.62rem; text-transform: uppercase; letter-spacing: 0.04em; color: #93A399; }

.rankingCardScore { font-family: 'Bebas Neue', sans-serif; font-size: 1.2rem; color: #E8A33D; }

.rankingCardStats {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem 0.8rem;
  margin-top: 0.45rem;
  color: #B7C4BB;
  font-size: 0.78rem;
}

.rankingCardStats b { color: #F2EFE4; }

.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
}

.table th {
  text-align: left;
  color: #93A399;
  font-weight: 600;
  padding: 0.5rem 0.6rem;
  border-bottom: 1px solid #354A40;
  white-space: nowrap;
}

.table td {
  padding: 0.5rem 0.6rem;
  border-bottom: 1px dashed #2A3831;
}

.scoreCell { font-family: 'Bebas Neue', sans-serif; font-size: 1.1rem; color: #E8A33D; }

.rowInactive { opacity: 0.5; }

.voteRow {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.4rem 0;
  border-bottom: 1px dashed #2A3831;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.votedTag { color: #9AD6AE; font-size: 0.85rem; }

.voteFormInline { display: flex; gap: 0.4rem; align-items: center; flex-wrap: wrap; }

.spectatorsSection {
  margin-top: 1rem;
  padding-top: 0.75rem;
  border-top: 1px solid #2A3831;
}

.spectatorsTitle { margin: 0 0 0.2rem 0; font-size: 0.95rem; color: #B7C4BB; }

.tagSpectator {
  font-size: 0.68rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: #93A399;
  border: 1px solid #3A4A41;
  border-radius: 4px;
  padding: 0.05rem 0.3rem;
}

.spectatorRowActions { display: flex; gap: 0.6rem; align-items: center; flex-wrap: wrap; }

.removeSpectatorBtn {
  color: #93A399;
  border-color: #2A3831;
}

.addSpectatorBtn { margin-top: 0.75rem; }

.btnBlock { display: block; width: 100%; text-align: center; }

.addSpectatorPanel {
  margin-top: 0.75rem;
  background: #1C2A24;
  border: 1px solid #2A3831;
  border-radius: 6px;
  padding: 0.6rem 0.75rem;
}

.addSpectatorList { list-style: none; margin: 0 0 0.5rem 0; padding: 0; }

.addSpectatorList li {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.3rem 0;
  border-bottom: 1px dashed #2A3831;
  gap: 0.5rem;
}

.mvpResult { color: #F2C97D; font-weight: 600; }

.otherVotesList {
  list-style: none;
  padding: 0;
  margin: 0.4rem 0 0 0;
  color: #93A399;
  font-size: 0.85rem;
}

.otherVotesList li {
  padding: 0.2rem 0;
}

.votingTimer {
  color: #F2C97D;
  font-size: 0.85rem;
  font-weight: 600;
  margin-bottom: 0.5rem;
}

.presetRow { display: flex; gap: 0.5rem; flex-wrap: wrap; }

.gameFooterActions {
  margin-top: 1.5rem;
  padding-top: 1rem;
  border-top: 1px solid #2A3831;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}

.footerActionRow {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
  flex-wrap: wrap;
}

.footerActionInfo strong { display: block; }
.footerActionInfo p { margin: 0.15rem 0 0; }



.dangerZone {
  margin-top: 1.5rem;
  padding-top: 0.75rem;
  border-top: 1px solid #2A3831;
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 0.85rem;
  color: #93A399;
}

@media (max-width: 560px) {
  .teamsRow { grid-template-columns: 1fr; }
  .wordmark { font-size: 1.8rem; }
}
`;
