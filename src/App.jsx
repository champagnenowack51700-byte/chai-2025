import React, { useState, useEffect, useCallback } from "react";
import { initializeApp } from "firebase/app";
import { getFirestore, collection, doc, setDoc, deleteDoc, getDocs, onSnapshot, writeBatch } from "firebase/firestore";


// Firebase config
const firebaseConfig = {
  apiKey: "AIzaSyDRTi_7yt5u0Vnc396fCZVXGZAmgpIFsEs",
  authDomain: "gestion-chai-nowack.firebaseapp.com",
  projectId: "gestion-chai-nowack",
  storageBucket: "gestion-chai-nowack.firebasestorage.app",
  messagingSenderId: "869476292374",
  appId: "1:869476292374:web:469b1f38ddbc93bc24e237"
};
const firebaseApp = initializeApp(firebaseConfig);
// Vider le localStorage au demarrage pour eviter conflits avec Firebase
try { 
  const keysToRemove = Object.keys(localStorage).filter(k=>k.startsWith("chai_"));
  keysToRemove.forEach(k=>localStorage.removeItem(k));
} catch(e) {}
const db = getFirestore(firebaseApp);  // uses (default) database

// Protection : tant que la base n'a pas été lue correctement, aucune écriture n'est envoyée.
// (Si la lecture échoue — quota dépassé, pas de réseau… — l'appli affiche des données incomplètes ou d'exemple :
//  les enregistrer écraserait les vraies données.)
let FB_LECTURE_OK = false;
let FB_DERNIERE_ERREUR = "";
let FB_ALERTE_AFFICHEE = false;
const fbBloque = () => {
  if(FB_LECTURE_OK) return false;
  if(!FB_ALERTE_AFFICHEE){
    FB_ALERTE_AFFICHEE = true; setTimeout(()=>{ FB_ALERTE_AFFICHEE = false; }, 20000);
    alert("Enregistrement bloqué : la base de données n'a pas pu être lue (" + (FB_DERNIERE_ERREUR||"connexion") + ").\n\nLes données affichées peuvent être incomplètes : rien n'est enregistré pour ne pas écraser vos vraies données. Rechargez la page plus tard.");
  }
  return true;
};
// Helper: save a document
const fbSave = (col, id, data) => {
  if(fbBloque()) return Promise.reject(new Error("Base non lue : enregistrement bloqué"));
  const clean = JSON.parse(JSON.stringify(data)); // strip undefined
  return setDoc(doc(db, col, String(id)), {...clean, _ts: new Date().toISOString()});
};
const fbDelete = (col, id) => fbBloque() ? Promise.reject(new Error("Base non lue : suppression bloquée")) : deleteDoc(doc(db, col, String(id)));
// Tolérance (en L) sous laquelle un reliquat de volume est considéré comme
// un résidu d'arrondi et non un vrai reste de vin dans le fût.
const SEUIL_VIDE = 0.5;
const estVide = (v) => (v||0) <= SEUIL_VIDE;
// Remet un fût à l'état vierge ("--Vide--") : ne conserve que les caractéristiques
// physiques du fût lui-même (numéro/id, volume, tonnelier, grain, chauffe).
// Tout ce qui décrit le vin qu'il contenait est effacé.
// L'historique des mouvements et les notes de dégustation sont stockés à part
// (collections "degustations" / mouvements) et ne sont donc jamais impactés.
// cycleVin : compteur des vins successifs d'un fût. Il augmente à chaque vidage, pour que les notes
// de dégustation de l'ancien vin ne soient plus attribuées au nouveau.
const viderFut = (t) => ({
  ...t,
  // Le vin qui sort du fût est mémorisé (pour nommer ses notes de dégustation une fois le fût vide)
  ...((t.statut==="vide" && !t.contenuActuel) ? {} : {dernierVin:{
    denomination:t.denomination||"", millesime:t.millesime||"", appellation:t.appellation||"", marc:t.marc||"", certif:t.certif||"",
    cycle:t.cycleVin||0, dateVidage:new Date().toISOString().slice(0,10)}}),
  cycleVin: (t.statut==="vide" && !t.contenuActuel) ? (t.cycleVin||0) : (t.cycleVin||0)+1,
  statut: "vide",
  contenuActuel: 0,
  appellation: "",
  denomination: "",
  millesime: null,
  marc: "",
  cepage: "",
  certif: "",
  volumeRI: 0,
  commentaire: "",
});
// Seuil (en HL) sous lequel une cuve de cuverie est consideree comme vide.
const CUVE_VIDE_SEUIL_HL = 0.05; // 5 L
// Calcule le nouveau contenu (HL) d'une cuve de cuverie et efface la note de
// contenu (+ statut BIO) quand elle revient a 0, comme pour les fûts.
const majCuveContenu = (c, newContenuHL) => {
  const val = Math.max(0, Math.round(newContenuHL*100)/100);
  if(val<=CUVE_VIDE_SEUIL_HL) {
    return {...c, contenuActuelHL:"0", notes:"", isBio:false};
  }
  return {...c, contenuActuelHL:String(val)};
};
const fmt = (d) => {
  if(!d) return "-";
  const parts = d.slice(0,10).split("-");
  if(parts.length===3) return parts[2]+"/"+parts[1]+"/"+parts[0];
  return d;
};

// -- Persistance de la navigation dans l'URL (pour rester sur la meme page apres un rafraichissement) --
// ===== Lecture d'une facture : entrées en stock =====
// Lignes de texte d'un PDF (texte positionné de pdf.js regroupé par ligne)
const lignesTextePdf = (pages) => pages.flatMap(items=>{
  const lignes = [];
  [...items].filter(i=>i.str && i.str.trim()).sort((a,b)=>b.y-a.y || a.x-b.x).forEach(i=>{
    const l = lignes.find(l=>Math.abs(l.y-i.y)<=2.5);
    if(l) l.items.push(i); else lignes.push({y:i.y, items:[i]});
  });
  return lignes.map(l=>l.items.sort((a,b)=>a.x-b.x).map(i=>i.str.trim()).join("  ").replace(/\s{3,}/g,"  ").trim()).filter(Boolean);
});
const normTxtFacture = (x) => String(x||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/\s+/g," ").trim();
const uniteNormFacture = (u) => { const x=String(u||"").toLowerCase(); return /^(l|lt|litre|litres)$/.test(x)?"l":/^(kg|kgs)$/.test(x)?"kg":/^(g|gr)$/.test(x)?"g":/^ml$/.test(x)?"ml":x; };
// Repère sur chaque ligne un produit du stock et devine la quantité (nombre d'unités × conditionnement)
const analyserFactureStock = (lignes, produits, conv) => {
  const res = [];
  lignes.forEach(txt=>{
    const t = normTxtFacture(txt);
    // Nom complet du produit, sinon son premier mot (5 lettres au moins) : « Héliocuivre (cuivre 400) » → « heliocuivre »
    const motCle = (p) => { const n=normTxtFacture(p.nom); if(n.length>=3 && t.includes(n)) return n; const m=(n.match(/[a-z0-9-]{5,}/)||[])[0]; return m && t.includes(m) ? m : null; };
    const cand = produits.map(p=>({p, k:motCle(p)})).filter(x=>x.k).sort((a,b)=>b.k.length-a.k.length)[0];
    if(!cand) return;
    const p = cand.p, nomN = cand.k;
    const apres = t.slice(t.indexOf(nomN)+nomN.length);
    // Conditionnement : « 5 L », « 25 kg », « 10 litres »
    const mc = t.match(/(\d+(?:[.,]\d+)?)\s*(kgs?|kg|gr?|l|lt|litres?|ml)\b/);
    const cont = mc ? parseFloat(mc[1].replace(",",".")) : null, uniteC = mc ? uniteNormFacture(mc[2]) : null;
    // Quantité : premier nombre « seul » après le nom (ni conditionnement, ni prix, ni pourcentage)
    const sansCont = mc ? apres.replace(mc[0], " ") : apres;
    const cands = [...sansCont.matchAll(/(?:^|[\s(x×])(\d+(?:[.,]\d+)?)(?=$|[\s)])/g)].map(m=>m[1])
      .filter(n=>!/[.,]\d{2}$/.test(n) || /[.,]00$/.test(n));
    const qte = cands.length ? parseFloat(cands[0].replace(",",".")) : (cont ? 1 : null);
    let quantite = null, detail = "";
    if(qte!=null){
      if(cont){ const f = conv(uniteC, String(p.unite||"").toLowerCase()); quantite = Math.round(qte*cont*f*1000)/1000; detail = `${qte} × ${cont} ${uniteC}`; }
      else { quantite = qte; detail = `${qte}`; }
    }
    res.push({produitId:p.id, nom:p.nom, texte:txt, quantite, detail});
  });
  return res;
};

// ===== Justificatifs : classement de tous les documents (collections pdfDocs + pdfFactures) =====
const JUSTIF_DOMAINES = {
  vigne:    {lbl:"Vigne",          ic:"🌿", c:"#2d6a00", bg:"#e6f2dc"},
  vinif:    {lbl:"Vinification",   ic:"🍷", c:"#7a1f3d", bg:"#f5e3ea"},
  stock:    {lbl:"Stock produits", ic:"📦", c:"#7a5200", bg:"#f5ead4"},
  officiel: {lbl:"Officiel",       ic:"🏛", c:"#185FA5", bg:"#e6f0fb"},
  labo:     {lbl:"Laboratoire",    ic:"🧪", c:"#533AB7", bg:"#ece6f7"},
  autre:    {lbl:"Divers",         ic:"📁", c:"#6a5838", bg:"#f0ede8"},
};
const JUSTIF_CATS = [
  {cat:"traitements",         dom:"vigne",    lbl:"Traitements"},
  {cat:"biodynamie",          dom:"vigne",    lbl:"Biodynamie"},
  {cat:"amendements",         dom:"vigne",    lbl:"Amendements"},
  {cat:"oeno_vendanges",      dom:"vinif",    lbl:"Vendanges / pressoir"},
  {cat:"oeno_mouvements",     dom:"vinif",    lbl:"Élevage / mouvements"},
  {cat:"oeno_tirages",        dom:"vinif",    lbl:"Tirage"},
  {cat:"stock_produits",      dom:"stock",    lbl:"Achats de produits"},
  {cat:"declaration_recolte", dom:"officiel", lbl:"Déclaration de récolte"},
  {cat:"parcellaire_civc",    dom:"officiel", lbl:"Parcellaire CIVC"},
  {cat:"autre_officiel",      dom:"officiel", lbl:"Autre document officiel"},
  {cat:"analyses_labo",       dom:"labo",     lbl:"Bulletins d'analyses"},
  {cat:"autre",               dom:"autre",    lbl:"Divers"},
];
const JUSTIF_TYPES = {
  facture:          {lbl:"Facture / BL",            ic:"🧾"},
  certificat_bio:   {lbl:"Certificat bio",          ic:"🌿"},
  fiche_technique:  {lbl:"Fiche technique",         ic:"📋"},
  calendrier:       {lbl:"Calendrier / prestataire",ic:"📅"},
  officiel:         {lbl:"Document officiel",       ic:"🏛"},
  bulletin_analyse: {lbl:"Bulletin d'analyses",     ic:"🧪"},
  autre:            {lbl:"Autre",                   ic:"📄"},
};

// Menu principal regroupé par étape du travail ; chaque rubrique affiche ses sous-onglets
const MENU_GROUPES = [
  {id:"accueil",  lbl:"Accueil",         pages:[["dashboard","Accueil"]]},
  {id:"vigne",    lbl:"Vigne",           pages:[["parcelles","Parcelles"],["vigne","Traitements"]]},
  {id:"vendanges",lbl:"Vendanges",       pages:[["vendanges","Vendanges"],["rendement","Rendement"]]},
  {id:"chai",     lbl:"Chai",            pages:[["tonneaux","Chai & Cuverie"],["mouvements","Mouvements"],["assemblage","Assemblage"]]},
  {id:"suivi",    lbl:"Suivi des vins",  pages:[["analyses","Analyses"],["degustations","Dégustation"]]},
  {id:"tirage",   lbl:"Tirage & Stock",  pages:[["tirages","Tirage"],["stock","Stock"]]},
  {id:"justif",   lbl:"Justificatifs",   pages:[["justif_vigne","🌿 Vigne"],["justif_vinif","🍷 Vinification"],["justif_stock","📦 Stock produits"],["justif_officiel","🏛 Officiel"],["justif_labo","🧪 Laboratoire"],["justif_autre","📁 Divers"],["justif_fournisseurs","🏷 Par fournisseur"],["justif_audit","⚠ À vérifier (audit bio)"]]},
];
const groupeDeVue = (v) => MENU_GROUPES.find(g=>g.pages.some(([x])=>x===(v==="fiche"?"tonneaux":v==="justificatifs"?"justif_vigne":v))) || MENU_GROUPES[0];
const VALID_VIEWS = ["dashboard","parcelles","vigne","vendanges","rendement","tonneaux","mouvements","degustations","analyses","assemblage","tirages","stock","fiche","justificatifs","justif_vigne","justif_vinif","justif_stock","justif_officiel","justif_labo","justif_autre","justif_fournisseurs","justif_audit"];
const getInitialView = () => {
  try {
    const v = new URLSearchParams(window.location.search).get("view");
    return VALID_VIEWS.includes(v) ? v : "dashboard";
  } catch(e) { return "dashboard"; }
};
const getInitialUrlParam = (key) => {
  try {
    return new URLSearchParams(window.location.search).get(key) || null;
  } catch(e) { return null; }
};

const fbLoad = async (col, setter) => {
  try {
    const snap = await getDocs(collection(db, col));
    const data = snap.docs.map(d => ({...d.data(), id: d.id}));
    if(data.length > 0) setter(data);
    return true;
  } catch(e) {
    console.error("fbLoad error", col, e);
    FB_DERNIERE_ERREUR = [e?.code, e?.message].filter(Boolean).join(" : ").slice(0,200) || String(e);
    return false;
  }
};

const INIT_TONNEAUX = [
  // == VINS CLAIRS 2025 ======================================================
  { id:"23.28", appellation:"vins_clairs_2025", denomination:"FONTINETTE",         millesime:2025, volume:500, certif:"BIO", tonnelier:"Francois Frère",  statut:"actif", marc:5, contenuActuel:500 },
  { id:"23.29", appellation:"vins_clairs_2025", denomination:"FONTINETTE",         millesime:2025, volume:500, certif:"BIO", tonnelier:"Francois Frère",  statut:"actif", marc:5, contenuActuel:500 },
  { id:"23.14", appellation:"vins_clairs_2025", denomination:"FONTINETTE",         millesime:2025, volume:500, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:5, contenuActuel:500 },
  { id:"21.44", appellation:"vins_clairs_2025", denomination:"FONTINETTE",         millesime:2025, volume:320, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:5, contenuActuel:320 },
  { id:"21.47", appellation:"vins_clairs_2025", denomination:"FONTINETTE",         millesime:2025, volume:320, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:5, contenuActuel:320 },
  { id:"22.29", appellation:"vins_clairs_2025", denomination:"BAUCH THOMAS DU BAS",millesime:2025, volume:228, certif:"BIO", tonnelier:"Saint Martin",     statut:"actif", marc:6, contenuActuel:228 },
  { id:"20.15", appellation:"vins_clairs_2025", denomination:"BAUCH THOMAS DU BAS",millesime:2025, volume:228, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:6, contenuActuel:228 },
  { id:"21.48", appellation:"vins_clairs_2025", denomination:"BAUCH THOMAS DU BAS",millesime:2025, volume:228, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:6, contenuActuel:228 },
  { id:"105",   appellation:"vins_clairs_2025", denomination:"BAUCH THOMAS DU BAS",millesime:2025, volume:228, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:6, contenuActuel:228 },
  { id:"22.52", appellation:"vins_clairs_2025", denomination:"BAUCH THOMAS DU BAS",millesime:2025, volume:228, certif:"BIO", tonnelier:"D",                statut:"actif", marc:6, contenuActuel:228 },
  { id:"69",    appellation:"vins_clairs_2025", denomination:"BAUCH THOMAS DU BAS",millesime:2025, volume:228, certif:"BIO", tonnelier:"Chassin",          statut:"actif", marc:6, contenuActuel:228 },
  { id:"23.15", appellation:"vins_clairs_2025", denomination:"BAUCHETS THOMAS PN", millesime:2025, volume:500, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:7, contenuActuel:500 },
  { id:"23.13", appellation:"vins_clairs_2025", denomination:"BAUCHETS THOMAS PN", millesime:2025, volume:500, certif:"BIO", tonnelier:"ACF",              statut:"actif", marc:7, contenuActuel:500 },
  { id:"22.14", appellation:"vins_clairs_2025", denomination:"BAUCHETS THOMAS PN", millesime:2025, volume:320, certif:"BIO", tonnelier:"ACF",              statut:"actif", marc:7, contenuActuel:320 },
  { id:"22.47", appellation:"vins_clairs_2025", denomination:"BAUCHETS THOMAS PN", millesime:2025, volume:320, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:7, contenuActuel:320 },
  { id:"21.16", appellation:"vins_clairs_2025", denomination:"LAURINETTE MEUNIER", millesime:2025, volume:228, certif:"BIO", tonnelier:"Francois Frère",   statut:"actif", marc:8, contenuActuel:228 },
  { id:"109",   appellation:"vins_clairs_2025", denomination:"LAURINETTE MEUNIER", millesime:2025, volume:228, certif:"BIO", tonnelier:"Jadot",            statut:"actif", marc:8, contenuActuel:228 },
  { id:"21.39", appellation:"vins_clairs_2025", denomination:"LAURINETTE MEUNIER", millesime:2025, volume:228, certif:"BIO", tonnelier:"Francois Frère",   statut:"actif", marc:8, contenuActuel:228 },
  { id:"22.38", appellation:"vins_clairs_2025", denomination:"LAURINETTE MEUNIER", millesime:2025, volume:228, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:8, contenuActuel:228 },
  { id:"104",   appellation:"vins_clairs_2025", denomination:"LAURINETTE MEUNIER", millesime:2025, volume:228, certif:"BIO", tonnelier:"Saint martin",     statut:"actif", marc:8, contenuActuel:228 },
  { id:"81",    appellation:"vins_clairs_2025", denomination:"LAURINETTE MEUNIER", millesime:2025, volume:228, certif:"BIO", tonnelier:"Chassins",         statut:"actif", marc:8, contenuActuel:228 },
  { id:"23.26", appellation:"vins_clairs_2025", denomination:"TERRES BLEUES",      millesime:2025, volume:500, certif:"BIO", tonnelier:"Francois Frère",   statut:"actif", marc:11, contenuActuel:500 },
  { id:"23.27", appellation:"vins_clairs_2025", denomination:"TERRES BLEUES",      millesime:2025, volume:500, certif:"BIO", tonnelier:"Francois Frère",   statut:"actif", marc:11, contenuActuel:500 },
  { id:"22.41", appellation:"vins_clairs_2025", denomination:"TERRES BLEUES",      millesime:2025, volume:320, certif:"BIO", tonnelier:"ACF",              statut:"actif", marc:11, contenuActuel:320 },
  { id:"22.30", appellation:"vins_clairs_2025", denomination:"MAISONS BRULEES",    millesime:2025, volume:228, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:12, contenuActuel:228 },
  { id:"34",    appellation:"vins_clairs_2025", denomination:"MAISONS BRULEES",    millesime:2025, volume:228, certif:"BIO", tonnelier:"Chassins",         statut:"actif", marc:12, contenuActuel:228 },
  { id:"21.30", appellation:"vins_clairs_2025", denomination:"MAISONS BRULEES",    millesime:2025, volume:228, certif:"BIO", tonnelier:"Chassins",         statut:"actif", marc:12, contenuActuel:228 },
  { id:"57",    appellation:"vins_clairs_2025", denomination:"MAISONS BRULEES",    millesime:2025, volume:228, certif:"BIO", tonnelier:"Damy",             statut:"surveillance", marc:12, contenuActuel:228 },
  { id:"20.40", appellation:"vins_clairs_2025", denomination:"MAISONS BRULEES",    millesime:2025, volume:228, certif:"BIO", tonnelier:"Cavin",            statut:"actif", marc:12, contenuActuel:228 },
  { id:"71",    appellation:"vins_clairs_2025", denomination:"MAISONS BRULEES",    millesime:2025, volume:228, certif:"BIO", tonnelier:"",                 statut:"actif", marc:12, contenuActuel:228 },
  { id:"45682", appellation:"vins_clairs_2025", denomination:"VINCELLES TRY",      millesime:2025, volume:228, certif:"BIO", tonnelier:"Chassin B",        statut:"actif", marc:13, contenuActuel:228 },
  { id:"21.20", appellation:"vins_clairs_2025", denomination:"VINCELLES TRY",      millesime:2025, volume:228, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:13, contenuActuel:228 },
  { id:"21.41", appellation:"vins_clairs_2025", denomination:"VINCELLES TRY",      millesime:2025, volume:228, certif:"BIO", tonnelier:"Jadot",            statut:"actif", marc:13, contenuActuel:228 },
  { id:"22.13", appellation:"vins_clairs_2025", denomination:"VINCELLES TRY",      millesime:2025, volume:228, certif:"BIO", tonnelier:"ACF",              statut:"actif", marc:13, contenuActuel:228 },
  { id:"45923", appellation:"vins_clairs_2025", denomination:"ARPENTS ROUGE",      millesime:2025, volume:500, certif:"BIO", tonnelier:"Cavin",            statut:"actif", marc:14, contenuActuel:500 },
  { id:"23.22", appellation:"vins_clairs_2025", denomination:"ARPENTS ROUGE",      millesime:2025, volume:500, certif:"BIO", tonnelier:"Saint Martin",     statut:"actif", marc:14, contenuActuel:500 },
  { id:"23.23", appellation:"vins_clairs_2025", denomination:"ARPENTS ROUGE",      millesime:2025, volume:500, certif:"BIO", tonnelier:"Saint Martin",     statut:"actif", marc:14, contenuActuel:500 },
  { id:"22.42", appellation:"vins_clairs_2025", denomination:"ARPENTS ROUGE",      millesime:2025, volume:320, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:14, contenuActuel:320 },
  { id:"23.16", appellation:"vins_clairs_2025", denomination:"BELLEVUE",           millesime:2025, volume:500, certif:"BIO", tonnelier:"Cavin",            statut:"actif", marc:15, contenuActuel:500 },
  { id:"23.24", appellation:"vins_clairs_2025", denomination:"BELLEVUE",           millesime:2025, volume:500, certif:"BIO", tonnelier:"Saint Martin",     statut:"actif", marc:15, contenuActuel:500 },
  { id:"22.17", appellation:"vins_clairs_2025", denomination:"BELLEVUE",           millesime:2025, volume:320, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:15, contenuActuel:320 },
  { id:"22.16", appellation:"vins_clairs_2025", denomination:"BRANSCOURT",         millesime:2025, volume:320, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:18, contenuActuel:320 },
  { id:"22.54", appellation:"vins_clairs_2025", denomination:"BRANSCOURT",         millesime:2025, volume:500, certif:"BIO", tonnelier:"Francois Frère",   statut:"actif", marc:18, contenuActuel:500 },
  { id:"22.76", appellation:"vins_clairs_2025", denomination:"BRANSCOURT",         millesime:2025, volume:500, certif:"BIO", tonnelier:"Francois Frère",   statut:"actif", marc:18, contenuActuel:500 },
  { id:"22.44", appellation:"vins_clairs_2025", denomination:"TUILERIE",           millesime:2025, volume:320, certif:"BIO", tonnelier:"ACF",              statut:"actif", marc:19, contenuActuel:320 },
  { id:"22.18", appellation:"vins_clairs_2025", denomination:"TUILERIE",           millesime:2025, volume:320, certif:"BIO", tonnelier:"Mercurey",         statut:"actif", marc:19, contenuActuel:320 },
  { id:"21.24", appellation:"vins_clairs_2025", denomination:"TUILERIE",           millesime:2025, volume:320, certif:"BIO", tonnelier:"Cavin",            statut:"actif", marc:19, contenuActuel:320 },
  { id:"21.49", appellation:"vins_clairs_2025", denomination:"EPERNAY",            millesime:2025, volume:320, certif:"",    tonnelier:"Seguin Moreau",    statut:"actif", marc:0, contenuActuel:320 },
  { id:"25.22", appellation:"vins_clairs_2025", denomination:"LE MESNIL",          millesime:2025, volume:320, certif:"BIO", tonnelier:"",                 statut:"actif", marc:0, contenuActuel:320 },
  { id:"25.21", appellation:"vins_clairs_2025", denomination:"LES GOESSES CRU A",  millesime:2025, volume:228, certif:"BIO", tonnelier:"",                 statut:"actif", marc:0, contenuActuel:228 },
  { id:"103",   appellation:"vins_clairs_2025", denomination:"LES GOESSES CRU B",  millesime:2025, volume:228, certif:"BIO", tonnelier:"",                 statut:"actif", marc:0, contenuActuel:228 },
  { id:"23.18", appellation:"vins_clairs_2025", denomination:"TRY / FESTIGNY",     millesime:2025, volume:500, certif:"BIO", tonnelier:"",                 statut:"surveillance", marc:16, contenuActuel:500 },
  { id:"23.19", appellation:"vins_clairs_2025", denomination:"TRY / FESTIGNY",     millesime:2025, volume:500, certif:"BIO", tonnelier:"Seguin Moreau",    statut:"actif", marc:16, contenuActuel:500 },
  // == VINS DE RÉSERVE ======================================================
  { id:"C18.25",          appellation:"vins_reserve", denomination:"VDR TUILERIE 2020",           millesime:2020, volume:228,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:220 },
  { id:"22.34",           appellation:"vins_reserve", denomination:"MESNIL SUR OGER",             millesime:null, volume:228,  certif:"BIO",     tonnelier:"Chassin",       statut:"actif", contenuActuel:220 },
  { id:"22.27",           appellation:"vins_reserve", denomination:"AMBONNAY",                    millesime:null, volume:228,  certif:"BIO",     tonnelier:"Saint martin",  statut:"actif", contenuActuel:220 },
  { id:"Foudre Baptiste", appellation:"vins_reserve", denomination:"TUILERIE 2021-2022-2023",     millesime:null, volume:4000, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:3800 },
  { id:"Foudre 3",        appellation:"vins_reserve", denomination:"ASSEMBLAGE SA 2022",          millesime:null, volume:5000, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:4800 },
  { id:"Foudre 2",        appellation:"vins_reserve", denomination:"ASSEMBLAGE SA 2023",          millesime:null, volume:5000, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:4800 },
  { id:"Foudre 6",        appellation:"vins_reserve", denomination:"ASSEMBLAGE SA 2023",          millesime:null, volume:5000, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:4800 },
  { id:"Foudre Fernand",  appellation:"vins_reserve", denomination:"BAUCHETS 2021-2022-2023",     millesime:null, volume:4000, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:3800 },
  { id:"Cuve Font.",      appellation:"vins_reserve", denomination:"FONTINETTE 2022-2023",        millesime:null, volume:2550, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:2400 },
  { id:"Cuve Arp.",       appellation:"vins_reserve", denomination:"ARPENTS ROUGE 2020-2021-2023",millesime:null, volume:2550, certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:2400 },
  { id:"Foudre Cuis",     appellation:"vins_reserve", denomination:"CUIS 2020-2023",              millesime:null, volume:1000, certif:"NON BIO", tonnelier:"",              statut:"actif", contenuActuel:950 },
  { id:"Foudre Epernay",  appellation:"vins_reserve", denomination:"EPERNAY 2020-2023",           millesime:null, volume:1000, certif:"NON BIO", tonnelier:"",              statut:"actif", contenuActuel:950 },
  { id:"C18.26",          appellation:"vins_reserve", denomination:"FONT EXP",                    millesime:null, volume:228,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:220 },
  { id:"45681",           appellation:"vins_reserve", denomination:"VDR ARPENTS CLAIRS",          millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"46015",           appellation:"vins_reserve", denomination:"VDR TERRES BLEUES",           millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45924",           appellation:"vins_reserve", denomination:"VDR ARPENT ROUGE",            millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45740",           appellation:"vins_reserve", denomination:"VDR FONTINETTE",              millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45832",           appellation:"vins_reserve", denomination:"VDR DIVERS",                  millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45712",           appellation:"vins_reserve", denomination:"VDR ARPENT ROUGE",            millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45954",           appellation:"vins_reserve", denomination:"VDR FONTINETTE",              millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45985",           appellation:"vins_reserve", denomination:"VDR ARPENT ROUGE",            millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45862",           appellation:"vins_reserve", denomination:"VDR FONTINETTE",              millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45893",           appellation:"vins_reserve", denomination:"VDR ARPENT ROUGE",            millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45771",           appellation:"vins_reserve", denomination:"VDR FONTINETTE",              millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  { id:"45801",           appellation:"vins_reserve", denomination:"VDR ARPENT ROUGE",            millesime:null, volume:500,  certif:"BIO",     tonnelier:"",              statut:"actif", contenuActuel:480 },
  // == COTEAUX CHAMPENOIS ====================================================
  { id:"21.53",  appellation:"coteaux", denomination:"FONTINETTE ROUGE 2023",  millesime:2023, volume:228, certif:"BIO", tonnelier:"",             statut:"actif", contenuActuel:220 },
  { id:"128-3",  appellation:"coteaux", denomination:"COTEAUX FONTINETTE ROUGE",millesime:null, volume:228, certif:"BIO", tonnelier:"",             statut:"actif", contenuActuel:220 },
  { id:"458-1",  appellation:"coteaux", denomination:"COTEAUX FONTINETTE ROUGE",millesime:null, volume:228, certif:"BIO", tonnelier:"",             statut:"actif", contenuActuel:220 },
  { id:"D 2022", appellation:"coteaux", denomination:"COTEAUX FONTINETTE ROUGE",millesime:2022, volume:228, certif:"BIO", tonnelier:"",             statut:"actif", contenuActuel:220 },
  { id:"25.13",  appellation:"coteaux", denomination:"FONTINETTE ROUGE 2025",   millesime:2025, volume:500, certif:"",    tonnelier:"Saint Martin", statut:"actif", contenuActuel:480 },
  // == RATAFIA ===============================================================
  // 2019-2022
  { id:"46013", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"SM",   statut:"actif", contenuActuel:220 },
  { id:"22.37", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"DAMY", statut:"actif", contenuActuel:220 },
  { id:"45799", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"FF",   statut:"actif", contenuActuel:220 },
  { id:"22.23", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"SM",   statut:"actif", contenuActuel:220 },
  { id:"22.24", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"",     statut:"actif", contenuActuel:220 },
  { id:"45952", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"DAMY", statut:"actif", contenuActuel:220 },
  { id:"22.26", appellation:"ratafia", denomination:"RATAFIA 2019-2022", millesime:null, volume:228, certif:"", tonnelier:"SM",   statut:"actif", contenuActuel:220 },
  // 2023
  { id:"12",    appellation:"ratafia", denomination:"RATAFIA 2023", millesime:2023, volume:228, certif:"", tonnelier:"",   statut:"actif", contenuActuel:220 },
  { id:"82",    appellation:"ratafia", denomination:"RATAFIA 2023", millesime:2023, volume:228, certif:"", tonnelier:"",   statut:"actif", contenuActuel:220 },
  { id:"20.10", appellation:"ratafia", denomination:"RATAFIA 2023", millesime:2023, volume:228, certif:"", tonnelier:"",   statut:"actif", contenuActuel:220 },
  { id:"45830", appellation:"ratafia", denomination:"RATAFIA 2023", millesime:2023, volume:228, certif:"", tonnelier:"",   statut:"actif", contenuActuel:220 },
  { id:"45738", appellation:"ratafia", denomination:"RATAFIA 2023", millesime:2023, volume:228, certif:"", tonnelier:"SM", statut:"actif", contenuActuel:220 },
  { id:"45891", appellation:"ratafia", denomination:"RATAFIA 2023", millesime:2023, volume:228, certif:"", tonnelier:"SM", statut:"actif", contenuActuel:220 },
  // 2024
  { id:"45860", appellation:"ratafia", denomination:"RATAFIA 2024", millesime:2024, volume:228, certif:"", tonnelier:"SM", statut:"actif", contenuActuel:220 },
  { id:"22.25", appellation:"ratafia", denomination:"RATAFIA 2024", millesime:2024, volume:228, certif:"", tonnelier:"SM", statut:"actif", contenuActuel:220 },
];

// Notes de dégustation - Session du 09/04/2026
const INIT_DEGUSTATIONS = [
  { id:"d1", futId:"23.28", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Nez grillé - net droit" },
  { id:"d2", futId:"23.28", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.5, noteG:4.5, commentaire:"Equilibré, fruit/bois (mûre) - puissant équilibre" },
  { id:"d3", futId:"23.28", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Moins de bois - Plus de fruit - Acide et tannique" },
  { id:"d4", futId:"23.29", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.5, commentaire:"Nez grillé - net droit - sans longueur" },
  { id:"d5", futId:"23.29", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:4.0, commentaire:"Patissier, plain blanc (Acidité/Acidité verte)" },
  { id:"d6", futId:"23.29", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:2.0, noteG:2.5, commentaire:"Plus dilué - tannique au nez & bouche" },
  { id:"d7", futId:"23.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.0, noteG:3.0, commentaire:"Nez similaire - net droit - vin faible" },
  { id:"d8", futId:"23.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.5, longueur:2.5, noteG:3.0, commentaire:"Fumé grillé - noix cajou, boisé" },
  { id:"d9", futId:"23.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:2.0, noteG:3.5, commentaire:"Bois - Grillé - Fumé - Vol mais bcp tannin" },
  { id:"d10", futId:"21.44", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.0, noteG:3.0, commentaire:"Net - droit (Bon mais un peu creux)" },
  { id:"d11", futId:"21.44", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:1.5, noteG:2.0, commentaire:"Manque de netteté (Terreux/végétal)" },
  { id:"d12", futId:"21.44", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Plus élevé - Oxy - Vol en bouche" },
  { id:"d13", futId:"21.47", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.0, noteG:3.0, commentaire:"Nez vif, net, droit (sans prétention)" },
  { id:"d14", futId:"21.47", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Grillé, fumé, boisé traditionnel" },
  { id:"d15", futId:"21.47", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:2.5, noteG:4.0, commentaire:"Bois +++ - Fruits - Longueur" },
  { id:"d16", futId:"22.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Nez OK - riche - un peu grossier - manque d\'équilibre" },
  { id:"d17", futId:"22.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:1.5, noteG:1.5, commentaire:"Boisé réduction grillé (vaseux)" },
  { id:"d18", futId:"22.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:1.5, noteG:2.5, commentaire:"Pas de bois au nez - Acidité - Court" },
  { id:"d19", futId:"22.29", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Nez OK, riche" },
  { id:"d20", futId:"22.29", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:3.0, commentaire:"Mature - Fin léger animal" },
  { id:"d21", futId:"22.29", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:3.0, noteG:4.0, commentaire:"Structuré - Acide - Equilibre & Longueur" },
  { id:"d22", futId:"20.15", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.5, noteG:3.5, commentaire:"Net, droit++ - belle longueur" },
  { id:"d23", futId:"20.15", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:3.5, commentaire:"Franc, complet, riche" },
  { id:"d24", futId:"20.15", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Plus silex - volumineux en bouche + acidité" },
  { id:"d25", futId:"21.48", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Nez frais - riche" },
  { id:"d26", futId:"21.48", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.5, noteG:3.5, commentaire:"Franc, simple - Riche, gras, acide (Ananas?)" },
  { id:"d27", futId:"21.48", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:3.0, noteG:4.0, commentaire:"Boisé, grillé, fumée - Acidité & structuré" },
  { id:"d28", futId:"105", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.5, noteG:3.5, commentaire:"Joli nez + - Droit - net" },
  { id:"d29", futId:"105", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:2.5, commentaire:"Nez frais - Bois frais (Vif)" },
  { id:"d30", futId:"105", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:2.0, noteG:4.0, commentaire:"Fût au nez & bouche" },
  { id:"d31", futId:"22.52", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.0, noteG:3.0, commentaire:"Riche - beau vin - belle base" },
  { id:"d32", futId:"22.52", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:3.5, commentaire:"Franc - Classique - Boisé vanille (Standard, longueur aromatique vanillé)" },
  { id:"d33", futId:"22.52", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:1.0, noteG:2.5, commentaire:"Bois bien présent - pas de longueur" },
  { id:"d34", futId:"69", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Plus large - Fût fatigué" },
  { id:"d35", futId:"69", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:3.0, commentaire:"Frais - fin - équilibré (Vif, ferme, léger tannin)" },
  { id:"d36", futId:"69", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Fruits rouges, fûts ? - Complexe - acide" },
  { id:"d37", futId:"23.15", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.0, noteG:3.5, commentaire:"Très droit, équilibré, agréable" },
  { id:"d38", futId:"23.15", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.0, noteG:3.0, commentaire:"Boisé présent - moins fin" },
  { id:"d39", futId:"23.15", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.5, noteG:2.5, commentaire:"Bois moins présent au nez - Leger - Pas de puissance" },
  { id:"d40", futId:"23.13", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Droit, nez en fruit" },
  { id:"d41", futId:"23.13", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Nez harmonieux - équilibre vin bois" },
  { id:"d42", futId:"23.13", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:3.0, noteG:3.5, commentaire:"Pas bcp de vol - tannin présent en bouche" },
  { id:"d43", futId:"22.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:1.5, noteG:3.5, commentaire:"Un peu fermé, gourmand, riche et bon équilibre" },
  { id:"d44", futId:"22.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:3.5, commentaire:"Fruit noir - réservé - vif - dur" },
  { id:"d45", futId:"22.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:2.5, commentaire:"Plus sur les fruits - Pas de bois - Acide & Patine" },
  { id:"d46", futId:"22.47", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.0, noteG:3.5, commentaire:"Jolie nez gourmand" },
  { id:"d47", futId:"22.47", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Boisé, fin, un peu ?" },
  { id:"d48", futId:"22.47", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:3.0, noteG:4.0, commentaire:"Vieux bois - lactée - Longueur matière - Final acide" },
  { id:"d49", futId:"21.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Net droit - belle longueur - complet" },
  { id:"d50", futId:"21.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Boisé présent (manque de finesse)" },
  { id:"d51", futId:"21.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:2.0, noteG:4.0, commentaire:"Fruits & Acidité - Longueur" },
  { id:"d52", futId:"109", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Nez grillé - net - droit - précis" },
  { id:"d53", futId:"109", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.5, noteG:3.5, commentaire:"Légère rusticité" },
  { id:"d54", futId:"109", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:3.0, noteG:4.5, commentaire:"Grillé - Fruits rouge - acidité - Longueur" },
  { id:"d55", futId:"21.39", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.0, longueur:2.0, noteG:3.0, commentaire:"Droit, un vin moins complet (plus creux)" },
  { id:"d56", futId:"21.39", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.5, noteG:2.5, commentaire:"Boisé gourmand vanillé - equilibré" },
  { id:"d57", futId:"21.39", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:4.0, commentaire:"Bois - Tabac blanc - Rondeur - Acidité - Fond à la fin" },
  { id:"d58", futId:"22.38", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.5, longueur:2.5, noteG:4.0, commentaire:"Beau nez - net droit - un peu faible" },
  { id:"d59", futId:"22.38", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:3.0, noteG:4.0, commentaire:"Boisé équilibré" },
  { id:"d60", futId:"22.38", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:3.0, noteG:4.0, commentaire:"Moins de vol - Plus d\'acidité & longueur" },
  { id:"d61", futId:"104", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Nez grillé, net, droit, sec, fruit léger" },
  { id:"d62", futId:"104", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:3.0, commentaire:"Boisé - moins fin" },
  { id:"d63", futId:"104", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:2.5, noteG:4.5, commentaire:"Plus d\'alcool - Bois sec - Acidité - Austère" },
  { id:"d64", futId:"81", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Joli nez - fleurs - net droit - bon vin un peu marqué" },
  { id:"d65", futId:"81", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:3.0, commentaire:"boisé - fruit rouge, acidulé (groseille)" },
  { id:"d66", futId:"81", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:2.5, noteG:2.5, commentaire:"Pas beaucoup d\'évolution - fumé - Lacté" },
  { id:"d67", futId:"23.26", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Nez plus structuré - net droit - riche, bien construit" },
  { id:"d68", futId:"23.26", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.5, longueur:2.0, noteG:3.5, commentaire:"Boisé poivré" },
  { id:"d69", futId:"23.26", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:1.5, noteG:3.5, commentaire:"Moins expressif au nez - Bouche équilibré" },
  { id:"d70", futId:"23.27", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Goût boisé, net droit riche et gourmand" },
  { id:"d71", futId:"23.27", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:1.5, noteG:3.0, commentaire:"Nez riche expressif" },
  { id:"d72", futId:"23.27", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:2.0, noteG:2.5, commentaire:"Léger - Manque de vol - pas très expressif" },
  { id:"d73", futId:"22.41", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.5, noteG:4.0, commentaire:"Nez droit - franc, droit, pur" },
  { id:"d74", futId:"22.41", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Complet - aromatique (grillé) - simple" },
  { id:"d75", futId:"22.41", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:1.0, noteG:3.0, commentaire:"Bois présent - tannique & Acide - ?" },
  { id:"d76", futId:"22.30", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:3.5, noteG:4.0, commentaire:"Droit - net - belle longueur - vivant" },
  { id:"d77", futId:"22.30", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Fruit rouge - boisé frais" },
  { id:"d78", futId:"22.30", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:3.0, noteG:4.0, commentaire:"Pas bcp d\'expression au nez - Acidité fût +++" },
  { id:"d79", futId:"34", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Belle longueur - droit & complet" },
  { id:"d80", futId:"34", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.5, longueur:2.0, noteG:3.0, commentaire:"Complet - léger - fruit rouge - Harmonieux et équilibré" },
  { id:"d81", futId:"34", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Plus d\'équilibre, volume et acidité manque de ?" },
  { id:"d82", futId:"21.30", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:3.5, commentaire:"Net, frais, droit, riche, complet" },
  { id:"d83", futId:"21.30", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:2.5, commentaire:"Faible bois - Leger terreux (Intensité faible)" },
  { id:"d84", futId:"21.30", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Evolution - bois - Lactée - Acidité & tannin" },
  { id:"d85", futId:"57", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Frais au nez, riche, complexe" },
  { id:"d86", futId:"57", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Expressif harmonieux - vanille - complet/simple" },
  { id:"d87", futId:"57", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:0.5, longueur:1.0, noteG:2.0, commentaire:"Oxydée - fatiguée - Acidité et pas de corps" },
  { id:"d88", futId:"20.40", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Fin, net, droit, complexe, dense" },
  { id:"d89", futId:"20.40", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:1.5, noteG:3.0, commentaire:"Frais vert - malique" },
  { id:"d90", futId:"20.40", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Leger végétale - Fruits blanc - manque de longueur" },
  { id:"d91", futId:"71", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Jolie vin, net, droit, belle finesse" },
  { id:"d92", futId:"71", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:3.0, commentaire:"Simple - franc (Acidité)" },
  { id:"d93", futId:"71", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.0, commentaire:"Vanille - bois fin - toujours un manque de vol en bouche" },
  { id:"d94", futId:"45682", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:3.0, longueur:2.5, noteG:4.5, commentaire:"Net - droit - franc & complet" },
  { id:"d95", futId:"45682", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:3.0, longueur:2.5, noteG:3.5, commentaire:"Viande grillée (Chassin?) - Final tannique/Sciure" },
  { id:"d96", futId:"45682", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:2.0, noteG:3.0, commentaire:"Bois +++ / Bois et vins 2 choses différentes" },
  { id:"d97", futId:"21.20", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Jolie nez frais - net - franc & droit en fruit" },
  { id:"d98", futId:"21.20", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:4.0, commentaire:"Chêne chaud/Fruit frais - Complet - riche - rond - gras équilibré" },
  { id:"d99", futId:"21.20", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:1.0, noteG:3.5, commentaire:"Plus terreux - acidité & Tannique en bouche" },
  { id:"d100", futId:"21.41", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:3.0, noteG:4.0, commentaire:"Fruité - Net et précis" },
  { id:"d101", futId:"21.41", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.5, longueur:2.0, noteG:3.5, commentaire:"Vanillé - sucrant" },
  { id:"d102", futId:"21.41", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:1.5, noteG:3.5, commentaire:"Grillé - Fumée - Fruit rouge - Bien - Leger ?" },
  { id:"d103", futId:"22.13", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Jolie nez - net - droit - tendu" },
  { id:"d104", futId:"22.13", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Boisé - vanillé (Classique, puissance/acidité)" },
  { id:"d105", futId:"22.13", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:4.0, commentaire:"Fût bien intégré, acidité, longueur" },
  { id:"d106", futId:"45923", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Riche - droit - net - beau fruit - bonne base" },
  { id:"d107", futId:"45923", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.5, longueur:2.0, noteG:3.0, commentaire:"Complet - puissant - acide" },
  { id:"d108", futId:"45923", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:3.0, longueur:2.0, noteG:3.5, commentaire:"Bois + plus d\'évolution mais belle acidité" },
  { id:"d109", futId:"23.22", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Belle base" },
  { id:"d110", futId:"23.22", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.5, noteG:4.0, commentaire:"Frais - franc - Structure aérienne - légère - final technique" },
  { id:"d111", futId:"23.22", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:1.5, noteG:2.5, commentaire:"Plat, bois, oxydation" },
  { id:"d112", futId:"23.23", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Belle longueur - riche - net - droit" },
  { id:"d113", futId:"23.23", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Evolué - mature ox (Acidité fraiche)" },
  { id:"d114", futId:"23.23", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Acidité, corp longueur (Léger tannin en fin de bouche)" },
  { id:"d115", futId:"22.42", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Nez floral - belle longueur - riche & droit" },
  { id:"d116", futId:"22.42", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:4.0, commentaire:"Crémeux - Calcaire - Fruit complexité" },
  { id:"d117", futId:"22.42", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.5, noteG:3.5, commentaire:"Acidité, tannin léger végétale" },
  { id:"d118", futId:"23.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.0, noteG:3.5, commentaire:"Riche - beau - droit - complet" },
  { id:"d119", futId:"23.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Frais - légèrement mentholé?" },
  { id:"d120", futId:"23.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:4.0, commentaire:"Léger fumé - Grillé - longueur puis acidité" },
  { id:"d121", futId:"23.24", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:3.0, noteG:3.5, commentaire:"Frais, gourmand - complet - beau vin" },
  { id:"d122", futId:"23.24", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:4.0, commentaire:"Fumée viande grillée (Faible intensité)" },
  { id:"d123", futId:"23.24", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:2.0, noteG:3.5, commentaire:"Bois mieux intégré au nez - Bouche plus expressive - Final acide" },
  { id:"d124", futId:"22.17", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.5, commentaire:"Gourmand Beurré - Mais légère réduction" },
  { id:"d125", futId:"22.17", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:1.0, noteG:3.0, commentaire:"Frais - franc - fumé ; grain rugueux - Longueur moyenne" },
  { id:"d126", futId:"22.17", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.0, commentaire:"Beurré - pas bcp de longueur - technique" },
  { id:"d127", futId:"23.18", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Nez ok, droit riche en finesse, net, droit" },
  { id:"d128", futId:"23.18", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:2.0, commentaire:"Vif - grillé - cuir frais (Ferme, vif)" },
  { id:"d129", futId:"23.18", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:1.0, noteG:1.0, commentaire:"Animal + végetal (Acide mais pas concentré) ? brette" },
  { id:"d130", futId:"23.19", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Jolie nez, net, droit, plus de tension" },
  { id:"d131", futId:"23.19", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:2.5, commentaire:"Simple - Acidité, vif, frais" },
  { id:"d132", futId:"23.19", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:3.0, noteG:4.0, commentaire:"Pas bcp de bois mais longueur et tannin" },
  { id:"d133", futId:"21.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Jolie nez floral, frais, belle longueur plus complet" },
  { id:"d134", futId:"21.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:1.5, noteG:3.5, commentaire:"Mine de crayons + d\'acidité - minéralité (tuffeaux)" },
  { id:"d135", futId:"21.14", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.5, noteG:3.0, commentaire:"Patisserie - Beurre - Tannin + intégré au vin" },
  { id:"d136", futId:"23.25", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Belle fraîcheur, très droit, complet, beau vin" },
  { id:"d137", futId:"23.25", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:1.5, noteG:3.5, commentaire:"Nez frais - floral & boisé chêne (Harmonieux complet)" },
  { id:"d138", futId:"23.25", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Fruits à noyaux - Pas bcp de vol - Final tannique" },
  { id:"d139", futId:"23.20", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Nez gras - beurré (en malo?) beau bois" },
  { id:"d140", futId:"23.20", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:4.0, commentaire:"Nez équilibré (vin/bois)" },
  { id:"d141", futId:"23.20", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.0, commentaire:"Beurre - Vanille - Corp - Acidité & Tannin" },
  { id:"d142", futId:"23.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.0, noteG:4.0, commentaire:"Jolie nez, franc, légère reduc en beurre" },
  { id:"d143", futId:"23.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:1.0, noteG:3.0, commentaire:"Franc/fumé (cendre) - Faible expression du vin" },
  { id:"d144", futId:"23.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:3.0, commentaire:"Grillé - Bois - Pas de corp central - Tannique" },
  { id:"d145", futId:"22.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:3.0, noteG:2.5, commentaire:"Large - riche - Un peu grossier" },
  { id:"d146", futId:"22.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:1.5, noteG:3.0, commentaire:"Expressif - Puissant" },
  { id:"d147", futId:"22.16", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:2.5, commentaire:"Reglisse? Aerer - Manque de vol - Pointe acide" },
  { id:"d148", futId:"22.76", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.0, noteG:2.5, commentaire:"Oeil coloré - riche - droit bien fait" },
  { id:"d149", futId:"22.76", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Leger oeil - fruit rouge (Fraise) gourmand - Vif" },
  { id:"d150", futId:"22.76", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Légère acidité, volume, vin complet" },
  { id:"d151", futId:"22.54", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.0, noteG:2.5, commentaire:"Nez riche, plus ostère - Sans défaut mais lourd" },
  { id:"d152", futId:"22.54", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:2.0, commentaire:"Boisé - Fruits confiture" },
  { id:"d153", futId:"22.54", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:1.5, noteG:2.5, commentaire:"Bois mais Léger dilution, tannin à la fin" },
  { id:"d154", futId:"22.44", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.5, longueur:2.5, noteG:4.0, commentaire:"Frais, droit, complet - beau vin" },
  { id:"d155", futId:"22.44", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:3.0, commentaire:"Grillé, léger fumée" },
  { id:"d156", futId:"22.44", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:2.0, commentaire:"Réduit - Bois en bouche - longueur - Structure - Tannin" },
  { id:"d157", futId:"22.18", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.5, commentaire:"Nez légère réduction - frais - droit - plus ostère" },
  { id:"d158", futId:"22.18", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.0, longueur:2.0, noteG:4.0, commentaire:"Harmonieux - meilleur équilibre vin/bois" },
  { id:"d159", futId:"22.18", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:1.5, commentaire:"Réduit - Plat - Pas de volume - Tanique - ?" },
  { id:"d160", futId:"21.24", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.0, commentaire:"Nez réduit - Beau vin équilibré - net" },
  { id:"d161", futId:"21.24", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Boisé - fin - complet (Rugueux, puissance, tannique)" },
  { id:"d162", futId:"21.24", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:1.0, longueur:2.0, noteG:3.5, commentaire:"Bois & réduction - complexe au nez - Volume en bouche" },
  { id:"d163", futId:"21.49", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.5, commentaire:"Jolie vin - complet + belle tension" },
  { id:"d164", futId:"21.49", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:1.5, noteG:2.5, commentaire:"Franc - Puissant - Gourmand" },
  { id:"d165", futId:"21.49", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:1.5, noteG:3.5, commentaire:"Pas très nette mais bois ok sur le finale" },
  { id:"d166", futId:"25.22", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:2.5, longueur:2.5, noteG:4.0, commentaire:"Frais - droit - beau chardo" },
  { id:"d167", futId:"25.22", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.5, noteG:4.0, commentaire:"Body building ; Gras - puissant - rustique - fruité - lourd" },
  { id:"d168", futId:"25.22", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.0, noteG:4.0, commentaire:"Intense, fruits blanc - Acidité, fût très bien" },
  { id:"d169", futId:"25.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.5, noteG:3.5, commentaire:"Moins précis - net - plus ostère" },
  { id:"d170", futId:"25.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:2.0, longueur:2.0, noteG:3.5, commentaire:"Réservé - grillé - fin" },
  { id:"d171", futId:"25.21", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.0, longueur:2.5, noteG:3.5, commentaire:"Pas très propre, animal, fût bien intégré" },
  { id:"d172", futId:"103", session:"09/04/2026", date:"2026-04-09", degustateur:"Flavien", boise:1.0, longueur:1.0, noteG:3.0, commentaire:"?" },
  { id:"d173", futId:"103", session:"09/04/2026", date:"2026-04-09", degustateur:"Sébastien", boise:1.5, longueur:2.0, noteG:3.5, commentaire:"Puissant - Equilibré - complexe Rustique - Manque de finesse" },
  { id:"d174", futId:"103", session:"09/04/2026", date:"2026-04-09", degustateur:"Ricardo", boise:2.5, longueur:1.5, noteG:3.0, commentaire:"Complexe - Dense / Torréfié mais plat" },
];

const TYPES_MOUVEMENT = [
  { value:"ouillage",    label:"Ouillage",               icon:"ti-droplet",        color:"#185FA5" },
  { value:"soutirage",   label:"Soutirage (fût → fût)",  icon:"ti-arrows-exchange",color:"#1a7a40" },
  { value:"perte",       label:"Perte de volume",         icon:"ti-droplet-off",    color:"#cc2222" },
  { value:"remplissage", label:"Remplissage cuve",        icon:"ti-droplet-filled", color:"#533AB7" },
  { value:"batonnage",   label:"Bâtonnage",               icon:"ti-refresh",        color:"#5F5E5A" },
  { value:"ajout_produit",label:"Ajout produit",          icon:"ti-flask",          color:"#BA7517" },
  { value:"entonnage",    label:"Entonnage",               icon:"ti-beer",           color:"#2C3E50" },
  { value:"mutage",       label:"Mutage (rebêches + alcool)", icon:"ti-flask",          color:"#8B0000" },
  { value:"distillerie",  label:"Excédents (distillerie)", icon:"ti-truck-delivery", color:"#7a5200" },
];


// Appellations fixes (non liées au millésime)
const APPELLATION_FIXED = {
  vins_reserve: { label:"Vins de réserve", color:"#2C3E50", bg:"#E8E0D0", border:"#c89020" },
  ri:           { label:"RI",              color:"#185FA5", bg:"#d4e8f8", border:"#4a90d9" },
  coteaux:      { label:"Coteaux",         color:"#8B0000", bg:"#fdd0d0", border:"#c85050" },
  ratafia:      { label:"Ratafia",         color:"#5c2a08", bg:"#ecd8c4", border:"#9a6040" },
};
// Couleur unique pour tous les vins clairs (peu importe le millésime)
const VINS_CLAIRS_COLOR = { color:"#2d6a00", bg:"#d4edc0", border:"#7ab84880" };

// Retourne le config d'appellation pour un fût donné
function getApc(appellation) {
  if(!appellation) return { color:"#5a4a30", bg:"transparent", border:"#2a2a2c" };
  if(appellation.startsWith("vins_clairs")) return { ...VINS_CLAIRS_COLOR, label: appellation.replace("vins_clairs_","Vins clairs ").replace("vins_clairs","Vins clairs") };
  return APPELLATION_FIXED[appellation] || { color:"#5a4a30", bg:"transparent", border:"#2a2a2c" };
}

// Constante APPELLATION pour les sélecteurs - reconstituée dynamiquement dans le composant
const APPELLATION = {
  vins_reserve: APPELLATION_FIXED.vins_reserve,
  ri:           APPELLATION_FIXED.ri,
  coteaux:      APPELLATION_FIXED.coteaux,
  ratafia:      APPELLATION_FIXED.ratafia,
};
const getCepageStyle = (cepage) => {
  if(!cepage) return {bg:"#f5f5f0", color:"#6a6a5a", border:"#d0d0c0"};
  const c = cepage.toLowerCase();
  if(c.includes("pinot noir")) return {bg:"#1a0a12", color:"#f5c0d5", border:"#8B0000"};
  if(c.includes("meunier")) return {bg:"#6b2d4a", color:"#fde8f0", border:"#c05080"};
  if(c.includes("chardonnay")) return {bg:"#f5e8b0", color:"#5a4a00", border:"#c8a820"};
  if(c.includes("petit meslier")) return {bg:"#e8f0d0", color:"#3a5a10", border:"#7a9a30"};
  if(c.includes("voltis")) return {bg:"#e0f0e8", color:"#1a5a3a", border:"#40a060"};
  return {bg:"#f0ede8", color:"#5a4a38", border:"#b0a090"};
};
const statutParcelle = (p) => {
  if(!p.anneePlantation) return "production";
  const annee = parseInt(p.anneePlantation);
  const diff = new Date().getFullYear() - annee;
  if(diff <= 0) return "1ere_feuille";
  if(diff === 1) return "2eme_feuille";
  return "production";
};
const labelStatutParcelle = (p) => {
  const s = statutParcelle(p);
  if(s==="1ere_feuille") return "1ère feuille";
  if(s==="2eme_feuille") return "2ème feuille";
  return "En production";
};
const fmtDate = (d) => new Date(d).toLocaleDateString("fr-FR",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit"});
const typeLabel = (v) => TYPES_MOUVEMENT.find(t=>t.value===v)?.label||v;
const typeColor = (v) => TYPES_MOUVEMENT.find(t=>t.value===v)?.color||"#888";
const avg = (arr) => arr.length ? +(arr.reduce((a,b)=>a+b,0)/arr.length).toFixed(2) : null;
const stars = (n,max=5) => { if(!n) return "-"; const f=Math.round(n); return "*".repeat(f)+"o".repeat(max-f); };

// localStorage supprime - Firebase uniquement


const HIST_TRAITEMENTS = [
  // 2025
  {campagne:"2025",numero:"1",date:"2025-04-04",surface:"2.90 ha",cuivreTotal:250,produits:[{nom:"Bouillie Bordelaise",dose:"0.7kg/ha",matiereActive:"Cuivre",cuivre:250},{nom:"Nordox",dose:"130g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"5kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"2",date:"2025-04-15",surface:"8.68 ha",cuivreTotal:275,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:275},{nom:"Nordox",dose:"100g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"1.5l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"3",date:"2025-04-25",surface:"8.68 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:200},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"4",date:"2025-04-30",surface:"3.50 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:200},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2.5l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"5",date:"2025-05-08",surface:"7 ha",cuivreTotal:300,produits:[{nom:"Champ Flo",dose:"0.71l/ha",matiereActive:"Cuivre",cuivre:300},{nom:"Nordox",dose:"50g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2.5l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"6",date:"2025-05-16",surface:"7 ha",cuivreTotal:300,produits:[{nom:"Champ Flo",dose:"0.71l/ha",matiereActive:"Cuivre",cuivre:300},{nom:"Nordox",dose:"50g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2.5l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"7",date:"2025-05-21",surface:"8.68 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:200},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2.5l/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"8",date:"2025-05-28",surface:"7 ha",cuivreTotal:363,produits:[{nom:"Cham Flow",dose:"0.71l/ha",matiereActive:"Cuivre",cuivre:363},{nom:"Bouillie Bordelaise",dose:"230g/ha",matiereActive:"Cuivre"},{nom:"Nordox",dose:"86g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"10kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"9",date:"2025-06-04",surface:"8.68 ha",cuivreTotal:115,produits:[{nom:"Bouillie Bordelaise",dose:"0.57kg/ha",matiereActive:"Cuivre",cuivre:115},{nom:"Microthiol",dose:"7.5kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"10",date:"2025-06-10",surface:"8.68 ha",cuivreTotal:100,produits:[{nom:"Bouillie Bordelaise",dose:"0.5kg/ha",matiereActive:"Cuivre",cuivre:100},{nom:"Microthiol",dose:"7.5kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"11",date:"2025-06-13",surface:"3.50 ha",cuivreTotal:100,produits:[{nom:"Bouillie Bordelaise",dose:"0.5kg/ha",matiereActive:"Cuivre",cuivre:100},{nom:"Microthiol",dose:"7kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"12",date:"2025-06-18",surface:"8.68 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg",matiereActive:"Cuivre",cuivre:200},{nom:"Microthiol",dose:"5kg",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"13",date:"2025-06-27",surface:"8.68 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg",matiereActive:"Cuivre",cuivre:200},{nom:"Microthiol",dose:"7kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"14",date:"2025-07-03",surface:"8.68 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"0.5g/ha",matiereActive:"Cuivre",cuivre:200},{nom:"Nordox",dose:"143g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"5kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2025",numero:"15",date:"2025-07-16",surface:"8.68 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"0.5g/ha",matiereActive:"Cuivre",cuivre:200},{nom:"Nordox",dose:"143g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"4.5kg/ha",matiereActive:"Soufre"},{nom:"Armicarb",dose:"3kg/ha"}]},
  // 2024
  {campagne:"2024",numero:"1",date:"2024-03-28",surface:"2.60 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:200},{nom:"HelioSoufre",dose:"3l/ha",matiereActive:"Soufre"},{nom:"Microthiol",dose:"3kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"2",date:"2024-03-31",surface:"8.20 ha",cuivreTotal:240,produits:[{nom:"Bouillie Bordelaise",dose:"800g/ha",matiereActive:"Cuivre",cuivre:240},{nom:"Nordox",dose:"60g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"5kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"3",date:"2024-04-05",surface:"8.20 ha",cuivreTotal:350,produits:[{nom:"Champ Flo",dose:"0.7l/ha",matiereActive:"Cuivre",cuivre:350},{nom:"Nordox",dose:"70g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"4",date:"2024-04-12",surface:"8.20 ha",cuivreTotal:280,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:280},{nom:"Nordox",dose:"60g",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"5",date:"2024-04-15",surface:"8.20 ha",cuivreTotal:240,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:240},{nom:"Nordox",dose:"30g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"8kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"6",date:"2024-04-17",surface:"8.20 ha",cuivreTotal:140,produits:[{nom:"Bouillie Bordelaise",dose:"0.5kg/ha",matiereActive:"Cuivre",cuivre:140},{nom:"Nordox",dose:"30g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"6kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"7",date:"2024-04-22",surface:"8.20 ha",cuivreTotal:204,produits:[{nom:"Champ Flo",dose:"57cl/ha",matiereActive:"Cuivre",cuivre:204},{nom:"Microthiol",dose:"6kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"8",date:"2024-04-25",surface:"8.20 ha",cuivreTotal:100,produits:[{nom:"Bouillie Bordelaise",dose:"0.5kg/ha",matiereActive:"Cuivre",cuivre:100},{nom:"Microthiol",dose:"6kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"9",date:"2024-04-30",surface:"8.20 ha",cuivreTotal:280,produits:[{nom:"Champ Flo",dose:"55cl/ha",matiereActive:"Cuivre",cuivre:280},{nom:"Nordox",dose:"60g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"6kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"10",date:"2024-05-02",surface:"8.20 ha",cuivreTotal:280,produits:[{nom:"Champ Flo",dose:"55cl/ha",matiereActive:"Cuivre",cuivre:280},{nom:"Nordox",dose:"60g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"6kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"11",date:"2024-05-06",surface:"8.20 ha",cuivreTotal:200,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:200},{nom:"Essen-ciel",dose:"1l/ha",matiereActive:"Huile"},{nom:"Microthiol",dose:"6kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"2l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"12",date:"2024-05-15",surface:"8.60 ha",cuivreTotal:300,produits:[{nom:"Bouillie Bordelaise",dose:"1.5kg/ha",matiereActive:"Cuivre",cuivre:300},{nom:"Microthiol",dose:"10kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"13",date:"2024-05-21",surface:"8.20 ha",cuivreTotal:215,produits:[{nom:"Champ Flo",dose:"0.6l/ha",matiereActive:"Cuivre",cuivre:215},{nom:"Microthiol",dose:"10kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"14",date:"2024-05-23",surface:"8.20 ha",cuivreTotal:180,produits:[{nom:"Champ Flo",dose:"0.5l/ha",matiereActive:"Cuivre",cuivre:180},{nom:"Microthiol",dose:"10kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"15",date:"2024-05-29",surface:"8.20 ha",cuivreTotal:180,produits:[{nom:"Champ Flo",dose:"0.5l/ha",matiereActive:"Cuivre",cuivre:180},{nom:"Microthiol",dose:"10kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"16",date:"2024-06-01",surface:"8.20 ha",cuivreTotal:300,produits:[{nom:"Bouillie Bordelaise",dose:"500g/ha",matiereActive:"Cuivre",cuivre:300},{nom:"Nordox",dose:"250g/ha",matiereActive:"Cuivre"},{nom:"HelioSoufre",dose:"3l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"17",date:"2024-06-03",surface:"8.20 ha",cuivreTotal:300,produits:[{nom:"Bouillie Bordelaise",dose:"1.5kg",matiereActive:"Cuivre",cuivre:300},{nom:"HelioSoufre",dose:"7l/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"18",date:"2024-06-07",surface:"8.20 ha",cuivreTotal:300,produits:[{nom:"Bouillie Bordelaise",dose:"1.5kg",matiereActive:"Cuivre",cuivre:300},{nom:"HelioSoufre",dose:"3l",matiereActive:"Soufre"},{nom:"Microthiol",dose:"7kg/ha",matiereActive:"Soufre"},{nom:"Essen-ciel",dose:"1l/ha",matiereActive:"Orange"}]},
  {campagne:"2024",numero:"19",date:"2024-06-13",surface:"8.20 ha",cuivreTotal:230,produits:[{nom:"Champ Flo",dose:"0.5l/ha",matiereActive:"Cuivre",cuivre:230},{nom:"Nordox",dose:"60g/ha",matiereActive:"Cuivre"},{nom:"HelioSoufre",dose:"3l/ha",matiereActive:"Soufre"},{nom:"Microthiol",dose:"7kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"20",date:"2024-06-14",surface:"8.20 ha",cuivreTotal:180,produits:[{nom:"Champ Flo",dose:"0.5l/ha",matiereActive:"Cuivre",cuivre:180},{nom:"HelioSoufre",dose:"3l/ha",matiereActive:"Soufre"},{nom:"Microthiol",dose:"7kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"21",date:"2024-06-20",surface:"8.20 ha",cuivreTotal:300,produits:[{nom:"Champ Flo",dose:"0.8l/ha",matiereActive:"Cuivre",cuivre:300},{nom:"Microthiol",dose:"10kg/ha",matiereActive:"Soufre"},{nom:"Essen-ciel",dose:"1l/ha",matiereActive:"Orange"}]},
  {campagne:"2024",numero:"22",date:"2024-06-27",surface:"8.20 ha",cuivreTotal:300,produits:[{nom:"Bouillie Bordelaise",dose:"1.5kg/ha",matiereActive:"Cuivre",cuivre:300},{nom:"Microthiol",dose:"9kg/ha",matiereActive:"Soufre"},{nom:"HelioSoufre",dose:"1l/ha",matiereActive:"Soufre"},{nom:"Essen-ciel",dose:"1l/ha",matiereActive:"Orange"}]},
  {campagne:"2024",numero:"23",date:"2024-07-01",surface:"8.20 ha",cuivreTotal:412,produits:[{nom:"Bouillie Bordelaise",dose:"1.5kg/ha",matiereActive:"Cuivre",cuivre:412},{nom:"Nordox",dose:"150g/ha",matiereActive:"Cuivre"},{nom:"Microthiol",dose:"9kg/ha",matiereActive:"Soufre"}]},
  {campagne:"2024",numero:"24",date:"2024-07-10",surface:"8.20 ha",cuivreTotal:400,produits:[{nom:"Bouillie Bordelaise",dose:"1kg/ha",matiereActive:"Cuivre",cuivre:400},{nom:"Nordox",dose:"270g/ha",matiereActive:"Cuivre"}]},
];

// Quantité de produit pour un volume de vin, à partir d'un dosage texte ("40 g/hL", "5 mL/hL", "20 mg/L", "0,3 g/L"…)
const quantiteProduitPourVolume = (dosage, volL) => {
  const v = parseFloat(volL);
  const m = String(dosage||"").replace(",",".").match(/([0-9]+(?:\.[0-9]+)?)\s*(kg|g|mg|cl|ml|l)\s*\/\s*(hl|l)/i);
  if(!m || !(v>0)) return "";
  const dose = parseFloat(m[1]), u = m[2].toLowerCase(), par = m[3].toLowerCase();
  let q = dose * (par==="hl" ? v/100 : v);
  let unite = {kg:"kg",g:"g",mg:"mg",cl:"cL",ml:"mL",l:"L"}[u];
  if(unite==="mg" && q>=1000){ q/=1000; unite="g"; }
  if(unite==="g" && q>=1000){ q/=1000; unite="kg"; }
  if(unite==="mL" && q>=1000){ q/=1000; unite="L"; }
  return `${String(Math.round(q*100)/100).replace(".",",")} ${unite}`;
};

// Petite répartition BIO / non BIO affichée sous un total (barre proportionnelle + deux valeurs)
const RepartitionBio = ({bio=0, nonBio=0, unite="", decimales=2}) => {
  const total = (bio||0)+(nonBio||0);
  if(!(total>0)) return null;
  const f = (v) => decimales===0 ? Math.round(v).toLocaleString("fr-FR") : v.toLocaleString("fr-FR",{minimumFractionDigits:decimales,maximumFractionDigits:decimales});
  const pct = Math.round(bio/total*100);
  return (
    <div style={{marginTop:"8px"}}>
      <div style={{display:"flex",height:"5px",borderRadius:"3px",overflow:"hidden",background:"#e8e0d0"}}>
        <div style={{width:`${pct}%`,background:"#2d6a00"}} title={`BIO ${pct}%`}/>
        <div style={{flex:1,background:"#b8aa8c"}}/>
      </div>
      <div style={{display:"flex",justifyContent:"space-between",gap:"6px",marginTop:"4px",fontSize:"11px",flexWrap:"wrap"}}>
        <span style={{color:"#2d6a00",fontWeight:600,whiteSpace:"nowrap"}}>BIO {f(bio)} {unite}</span>
        <span style={{color:"#7a6840",whiteSpace:"nowrap"}}>Non BIO {f(nonBio)} {unite}</span>
      </div>
    </div>
  );
};

// Dose d'un produit de traitement, avec son unité.
// Anciennes saisies : texte libre ("0.7kg/ha"). Nouvelles saisies : nombre + unite (kg | L | g), exprimé par hectare.
const doseProduitTxt = (p) => {
  const d = String(p?.dose ?? "").trim();
  if(!d) return "";
  if(/^[0-9]+([.,][0-9]+)?$/.test(d)) return `${d.replace(".",",")} ${p.unite||"kg"}/ha`;
  return d;
};
// Quantité totale épandue = dose/ha x surface (ha), quand les deux sont des nombres
const quantiteTotaleProduit = (p, surface) => {
  const d = String(p?.dose ?? "").trim().replace(",",".");
  const surf = parseFloat(String(surface??"").replace(",","."));
  let val = null, unite = p?.unite||"kg";
  if(/^[0-9]+(\.[0-9]+)?$/.test(d)) val = parseFloat(d);
  else { const m = d.match(/^([0-9]+(?:\.[0-9]+)?)\s*(kg|l|g)\s*\/\s*ha$/i); if(m){ val=parseFloat(m[1]); unite = m[2].toLowerCase()==="l"?"L":m[2].toLowerCase(); } }
  if(val===null || !(surf>0)) return "";
  const q = Math.round(val*surf*1000)/1000;
  return `${String(q).replace(".",",")} ${unite}`;
};

// ===================== DOSSIER AUDIT BIO =====================
// Construit un ZIP classé par catégorie pour une période [debut, fin] (dates "AAAA-MM-JJ").
// libs = { JSZip, jsPDF, autoTable } (chargés à la demande pour ne pas alourdir l'application)
// data = { traitements, biodynamies, amendements, vendanges, mouvements, assemblages, tirages,
//          pdfDocs, pdfFactures, parcelles, cuvesCuverie, stockProduits }
// ===== Lecture des bulletins d'analyses de laboratoire (format IOC) =====
// pages : [[{str, x, y}, …], …] (texte positionné de chaque page, extrait par pdf.js)
const PARAMS_ANALYSE = [
  {k:"at",       lbl:"Acidité totale",   court:"Ac. tot.", u:"g H₂SO₄/L", re:/^acidit[eé] totale/i, dec:1},
  {k:"ph",       lbl:"pH",               court:"pH",       u:"",          re:/^ph$/i, dec:2},
  {k:"av",       lbl:"Acidité volatile", court:"Ac. vol.", u:"g H₂SO₄/L", re:/^acidit[eé] volatile/i, dec:2},
  {k:"so2l",     lbl:"SO₂ libre",        court:"SO₂ L",    u:"mg/L",      re:/^(dioxyde de soufre|anhydride sulfureux|so2|so₂) libre/i, dec:0},
  {k:"so2t",     lbl:"SO₂ total",        court:"SO₂ T",    u:"mg/L",      re:/^(dioxyde de soufre|anhydride sulfureux|so2|so₂) total/i, dec:0},
  {k:"malique",  lbl:"Acide malique",    court:"Malique",  u:"g/L",       re:/^acide (l-)?malique/i, dec:1},
  {k:"lactique", lbl:"Acide lactique",   court:"Lactique", u:"g/L",       re:/^acide (l-)?lactique/i, dec:1},
  {k:"sucres",   lbl:"Sucres (glucose + fructose)", court:"Sucres", u:"g/L", re:/^(sucres|glucose|fructose)/i, dec:1},
  {k:"densite",  lbl:"Densité",          court:"Densité",  u:"",          re:/^(densit|masse volumique)/i, dec:4},
  {k:"tav",      lbl:"TAV",              court:"TAV",      u:"% vol",     re:/^(titre alcoom|tav\b|alcool)/i, dec:2},
];
// Paramètre connu, ou paramètre lu tel quel sur le bulletin (clé « x_… », libellé gardé dans a.libelles)
const infoParam = (k, a) => PARAMS_ANALYSE.find(p=>p.k===k) || (()=>{ const l=a?.libelles?.[k]?.lbl || String(k).replace(/^x_/,"").replace(/_/g," "); return {k, lbl:l, court:l.length>14?l.slice(0,13)+"…":l, u:a?.libelles?.[k]?.u||"", dec:null}; })();
const clesParams = (liste) => { const set=new Set(); liste.forEach(a=>Object.keys(a.valeurs||{}).forEach(k=>set.add(k)));
  return [...PARAMS_ANALYSE.map(p=>p.k).filter(k=>set.has(k)), ...[...set].filter(k=>!PARAMS_ANALYSE.some(p=>p.k===k)).sort()]; };
const STATUTS_FA = {
  pas_commencee: {lbl:"Pas commencée",   ic:"⚪", c:"#7a6840", bg:"#f0ede8"},
  en_cours:      {lbl:"En cours",        ic:"🟡", c:"#8a6a00", bg:"#fbf3d0"},
  bloquee:       {lbl:"Lente / arrêtée", ic:"🔴", c:"#b03a2e", bg:"#fbe9e7"},
  terminee:      {lbl:"Terminée",        ic:"🟢", c:"#1a7a40", bg:"#e2f2e6"},
};
const statutFaDepuisTexte = (t) => {
  const u = String(t||"").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"");
  if(!/ALCOOLIQUE/.test(u)) return null;
  if(/PAS COMMENCEE|NON COMMENCEE|NON DEMARREE|PAS DEMARREE/.test(u)) return "pas_commencee";
  if(/ARRETEE|BLOQUEE|LANGUISSANTE|LENTE|STOPPEE/.test(u)) return "bloquee";
  if(/EN COURS|DEBUT/.test(u)) return "en_cours";
  if(/TERMINEE|ACHEVEE|FAITE|SECHE/.test(u)) return "terminee";
  return null;
};
const STATUTS_MALO = {
  pas_faite:    {lbl:"Pas faite",    ic:"⚪", c:"#7a6840", bg:"#f0ede8"},
  en_cours:     {lbl:"En cours",     ic:"🟡", c:"#8a6a00", bg:"#fbf3d0"},
  tres_avancee: {lbl:"Très avancée", ic:"🟠", c:"#a0520a", bg:"#fbe6d0"},
  terminee:     {lbl:"Terminée",     ic:"🟢", c:"#1a7a40", bg:"#e2f2e6"},
};
// "<0.2 (LQ)" -> {num:0.2, inf:true, brut:"<0.2 (LQ)"} ; "4.8" -> {num:4.8}
const lireValeurAnalyse = (txt) => {
  const brut = String(txt||"").replace(/\s+/g," ").trim();
  if(!brut || brut==="--" || /^nd$/i.test(brut)) return null;
  const m = brut.replace(",",".").match(/^([<>])?\s*(\d+(?:\.\d+)?)/);
  if(!m) return null;
  return {num:parseFloat(m[2]), inf:m[1]==="<", sup:m[1]===">", brut};
};
const statutMaloDepuisTexte = (t) => {
  const u = String(t||"").toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g,"");
  if(!/MALOLACTIQUE/.test(u)) return null;
  if(/PAS FAITE|N'EST PAS FAITE|NON FAITE|NON DEMARREE|PAS COMMENCEE/.test(u)) return "pas_faite";
  if(/TRES AVANCEE/.test(u)) return "tres_avancee";
  if(/EN COURS|DEBUT/.test(u)) return "en_cours";
  if(/TERMINEE|ACHEVEE|FAITE/.test(u)) return "terminee";
  return null;
};
const sansEspaces = (s) => String(s||"").toUpperCase().replace(/\s+/g,"");
const analyserBulletinLabo = (pages) => {
  const res = {rapport:"", date:"", labo:"", echantillons:[]};
  const toutTexte = pages.flat().map(i=>i.str).join("\n");
  res.rapport = (toutTexte.match(/RAPPORT D'ANALYSES?\s*N°\s*(\d+)/i)||[])[1] || "";
  const md = toutTexte.match(/\bLe\s+(\d{2})\/(\d{2})\/(\d{4})\s+à/i);
  if(md) res.date = `${md[3]}-${md[2]}-${md[1]}`;
  if(/INSTITUT OENOLOGIQUE DE CHAMPAGNE/i.test(toutTexte)) res.labo = "IOC Épernay";
  else res.labo = (pages[0]||[]).find(i=>/LABORATOIRE|INSTITUT|OENOLOG/i.test(i.str))?.str || "";
  const parEch = {};
  pages.forEach(items=>{
    // dédoublonnage (certains PDF répètent l'en-tête du tableau) et regroupement en lignes
    const vus = new Set();
    const its = items.filter(i=>i.str && i.str.trim()).filter(i=>{ const k=`${i.str}|${Math.round(i.x)}|${Math.round(i.y)}`; if(vus.has(k)) return false; vus.add(k); return true; });
    const lignes = [];
    [...its].sort((a,b)=>b.y-a.y || a.x-b.x).forEach(i=>{
      const l = lignes.find(l=>Math.abs(l.y-i.y)<=2.5);
      if(l) l.items.push(i); else lignes.push({y:i.y, items:[i]});
    });
    lignes.forEach(l=>{ l.items.sort((a,b)=>a.x-b.x); l.txt=l.items.map(i=>i.str).join(" ").replace(/\s+/g," ").trim(); l.lbl=l.items.filter(i=>i.x<150).map(i=>i.str).join(" ").trim(); });
    let bloc = null; const blocs = [];
    let modeComm = false, comm = null;
    const finComm = () => { if(comm && bloc) bloc.comms.push(comm); comm=null; };
    lignes.forEach((l,idx)=>{
      if(l.y < 45 || /^\d+\s*\/\s*\d+$/.test(l.txt)) return;              // pied de page
      if(/^Produit\b/i.test(l.lbl)){
        finComm(); modeComm=false;
        // même tableau répété : on garde le bloc existant
        if(bloc && !bloc.fini && Math.abs(bloc.yProduit-l.y)<3) return;
        bloc = {yProduit:l.y, cols:l.items.filter(i=>i.x>=150).map(i=>i.x), rows:{}, refLignes:[], comms:[], fini:false};
        blocs.push(bloc);
        bloc.rows.produit = l;
        return;
      }
      if(!bloc) return;
      if(/^Pour l['’]?[eé]chantillon/i.test(l.txt)){ finComm(); modeComm=true; bloc.fini=true; comm={entete:l.txt, txt:[]}; return; }
      if(modeComm){
        if(/^L['’]?Oenologue$|Oenologue$/i.test(l.txt) || /Pour les besoins des analyses|Ce rapport d'analyse|conséquent ne répond/i.test(l.txt)) return;
        if(comm && !/:\s*$/.test(comm.entete) && comm.txt.length===0 && !/^[A-ZÉ ]{6,}/.test(l.txt) && l.txt.length<80 && /:\s*$/.test(l.txt)){ comm.entete += " "+l.txt; return; }
        if(comm) comm.txt.push(l.txt);
        return;
      }
      if(bloc.fini) return;
      const lbl = l.lbl;
      if(/^Ref vin/i.test(lbl)){ bloc.enRef=true; bloc.refLignes.push(l); return; }
      if(/^Divers/i.test(lbl) || /^Volume/i.test(lbl)){ bloc.enRef=false; return; }
      if(/^N° ?Echantillon|^N° ?Échantillon/i.test(lbl)){ bloc.enRef=false; bloc.rows.ech=l; return; }
      if(/^Re[çc]u le/i.test(lbl)){ bloc.rows.recu=l; return; }
      if(/^Type\b/i.test(lbl)){ bloc.rows.type=l; return; }
      if(bloc.enRef && !lbl){ bloc.refLignes.push(l); return; }
      if(lbl){ bloc.enRef=false; (bloc.params ||= []).push(l); }
    });
    finComm();
    blocs.forEach(b=>{
      if(!b.cols.length) return;
      const col = (x) => { let best=-1, d=1e9; b.cols.forEach((cx,i)=>{ const dd=Math.abs(cx-x); if(dd<d){d=dd;best=i;} }); return d<=45?best:-1; };
      const cellules = (l) => { const out=b.cols.map(()=>[]); (l?.items||[]).filter(i=>i.x>=150).forEach(i=>{ const c=col(i.x); if(c>=0) out[c].push(i.str); }); return out.map(a=>a.join(" ").replace(/\s+/g," ").trim()); };
      const ech = cellules(b.rows.ech), recu = cellules(b.rows.recu), prod = cellules(b.rows.produit), typ = cellules(b.rows.type);
      const refs = b.cols.map(()=>[]);
      b.refLignes.forEach(l=>cellules(l).forEach((v,i)=>{ if(v) refs[i].push(v); }));
      const xMaxCol = Math.max(...b.cols) + 45;
      const lignesParams = (b.params||[]).map(l=>({l, p:PARAMS_ANALYSE.find(p=>p.re.test(l.lbl)), v:cellules(l),
        u:l.items.filter(i=>i.x>xMaxCol).map(i=>i.str).join("").replace(/gH2SO4\/L/i,"g H₂SO₄/L").trim()}));
      b.cols.forEach((_,i)=>{
        const refVin = refs[i].join(" ").replace(/\s+/g," ").replace(/\s*\/\s*/g,"/").trim();
        const numEch = ech[i] || "";
        if(!refVin && !numEch) return;
        const r = recu[i]?.match(/(\d{2})\/(\d{2})\/(\d{4})/);
        const valeurs = {}, bruts = {}, libelles = {};
        lignesParams.forEach(({l,p,v,u})=>{
          const val = lireValeurAnalyse(v[i]); if(!val) return;
          const k = p ? p.k : "x_"+String(l.lbl).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g,"_").replace(/^_|_$/g,"");
          valeurs[k] = val.num; if(val.inf||val.sup) bruts[k] = val.brut;
          if(!p) libelles[k] = {lbl:l.lbl, u};
        });
        const e = {echantillon:numEch, refVin, produit:prod[i]||"", type:typ[i]||"", dateReception:r?`${r[3]}-${r[2]}-${r[1]}`:"", valeurs, bruts, libelles, commentaires:[], statutLabo:null, statutFa:null, reanalyseJours:null};
        parEch[numEch||refVin] = e;
        res.echantillons.push(e);
      });
      // commentaires : rattachés aux échantillons cités dans l'en-tête « Pour l'échantillon … : »
      b.comms.forEach(cm=>{
        const liste = cm.entete.replace(/^Pour l['’]?[eé]chantillons?\s*/i,"").replace(/:\s*$/,"");
        const cles = liste.split(/\s*,\s*/).map(sansEspaces).filter(Boolean);
        const cibles = res.echantillons.filter(e=>cles.some(k=>k===sansEspaces(e.refVin) || (k.length>3 && sansEspaces(e.refVin).includes(k)) || (sansEspaces(e.refVin).length>3 && k.includes(sansEspaces(e.refVin)))));
        const texte = cm.txt.join(" ").replace(/\s+/g," ").trim();
        if(!texte) return;
        cibles.forEach(e=>{
          e.commentaires.push(texte);
          const st = statutMaloDepuisTexte(texte); if(st) e.statutLabo = st;
          const sf = statutFaDepuisTexte(texte); if(sf) e.statutFa = sf;
          const rj = texte.match(/dans\s*:?\s*(\d+)\s*jours/i); if(rj) e.reanalyseJours = parseInt(rj[1]);
        });
      });
    });
  });
  return res;
};
// Numéro de fût dans la référence du labo : « 22.46 MB/BAUCH BELLEVUE », « ARPENT R 23.19 », « 104 VINCELLES/TRY »
const futDepuisRefLabo = (refVin, idsFuts, cle) => {
  const toks = String(refVin||"").split(/[\s/]+/).filter(Boolean);
  const cands = toks.filter(t=>/^\d{2,3}[.,\-]\d{1,2}\+?$/.test(t) || /^\d{2,5}$/.test(t));
  const parCle = new Map(idsFuts.map(id=>[cle(id), id]));
  for(const c of cands){ const k=cle(c.replace(",",".")); if(parCle.has(k)) return {futId:parCle.get(k), connu:true, token:c}; }
  const c = cands.find(t=>/[.,\-]/.test(t)) || cands[0];
  return c ? {futId:cle(c.replace(",",".")), connu:false, token:c} : {futId:"", connu:false, token:""};
};
const designationRefLabo = (refVin, token) => String(refVin||"").replace(token||"\u0000","").replace(/\s+/g," ").replace(/^[\s/]+|[\s/]+$/g,"").trim();
// Texte positionné de chaque page d'un PDF (pdf.js, chargé à la demande)
const lirePdfTextePositionne = async (file) => {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  if(!pdfjs.GlobalWorkerOptions.workerSrc){
    pdfjs.GlobalWorkerOptions.workerSrc = (typeof window!=="undefined" && window.__PDFJS_WORKER__) || (await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url")).default;
  }
  const doc = await pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer())}).promise;
  const pages = [];
  for(let i=1;i<=doc.numPages;i++){
    const pg = await doc.getPage(i); const tc = await pg.getTextContent();
    pages.push(tc.items.filter(it=>it.str!=null).map(it=>({str:it.str, x:it.transform[4], y:it.transform[5]})));
  }
  return pages;
};

const construireDossierAuditBio = async (data, debut, fin, libs, nomDomaine="Champagne Nowack") => {
  const { JSZip, jsPDF, autoTable } = libs;
  const zip = new JSZip();
  const fmtD = (d) => { if(!d) return "-"; const p=String(d).slice(0,10).split("-"); return p.length===3?`${p[2]}/${p[1]}/${p[0]}`:String(d); };
  const dansPeriode = (d) => { if(!d) return false; const x=String(d).slice(0,10); return x>=debut && x<=fin; };
  const anDebut = parseInt(debut.slice(0,4)), anFin = parseInt(fin.slice(0,4));
  const anneeDansPeriode = (a) => { const n=parseInt(a); return !isNaN(n) && n>=anDebut && n<=anFin; };
  const periodeTxt = `du ${fmtD(debut)} au ${fmtD(fin)}`;
  const nomRacine = `Audit_bio_${debut}_au_${fin}`;
  const racine = zip.folder(nomRacine);
  const num = (v) => parseFloat(v)||0;
  const nomCuve = (id) => (data.cuvesCuverie||[]).find(c=>c.id===id)?.nom || id || "-";
  const nomParcelles = (v) => {
    const ids = v.parcelleIds&&v.parcelleIds.length>0 ? v.parcelleIds : (v.parcelleId?[v.parcelleId]:[]);
    const noms = ids.map(id=>(data.parcelles||[]).find(p=>p.id===id)?.nom).filter(Boolean);
    return noms.length ? noms.join(" + ") : "-";
  };
  const estBioVendange = (v) => {
    if(v.declasseNonBio) return false;
    const ids = v.parcelleIds&&v.parcelleIds.length>0 ? v.parcelleIds : (v.parcelleId?[v.parcelleId]:[]);
    return ids.length>0 && ids.every(id=>(data.parcelles||[]).find(p=>p.id===id)?.certification==="BIO");
  };
  // Les polices standard des PDF ne gèrent pas les emojis : on les retire
  const propre = (t) => String(t??"").replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu,"").replace(/\s+/g," ").trim();
  const nomFichier = (t) => propre(t).normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^a-zA-Z0-9._-]+/g,"_").replace(/_+/g,"_").replace(/^_|_$/g,"").slice(0,80) || "document";

  // ---------- Registres PDF ----------
  const registre = (titre, sousTitre, colonnes, lignes, totaux) => {
    const doc = new jsPDF({orientation:"landscape", unit:"mm", format:"a4"});
    doc.setFont("helvetica","bold"); doc.setFontSize(14); doc.setTextColor(44,62,80);
    doc.text(propre(`${nomDomaine} - ${titre}`), 14, 15);
    doc.setFont("helvetica","normal"); doc.setFontSize(9); doc.setTextColor(120,110,90);
    doc.text(propre(`Période ${periodeTxt} - ${sousTitre}`), 14, 21);
    autoTable(doc, {
      startY: 26,
      head: [colonnes.map(propre)],
      body: lignes.length ? lignes.map(l=>l.map(c=>(c&&typeof c==="object")?{...c,content:propre(c.content)}:propre(c))) : [[{content:"Aucune donnée sur la période.", colSpan:colonnes.length, styles:{fontStyle:"italic",textColor:[150,140,120]}}]],
      foot: totaux ? [totaux.map(propre)] : undefined,
      styles: {fontSize:7.5, cellPadding:1.6, overflow:"linebreak", valign:"top", lineColor:[230,222,205], lineWidth:0.1},
      headStyles: {fillColor:[245,232,204], textColor:[122,82,0], fontStyle:"bold"},
      footStyles: {fillColor:[240,237,232], textColor:[44,62,80], fontStyle:"bold"},
      alternateRowStyles: {fillColor:[252,250,245]},
      margin: {left:14, right:14},
      didDrawPage: () => {
        const h = doc.internal.pageSize.getHeight(), w = doc.internal.pageSize.getWidth();
        doc.setFontSize(7); doc.setTextColor(150,140,120);
        doc.text(`Généré le ${fmtD(new Date().toISOString())} - page ${doc.internal.getNumberOfPages()}`, w-14, h-6, {align:"right"});
      },
    });
    return doc.output("arraybuffer");
  };

  // ---------- Ajout des PDF stockés (base64) ----------
  const nomsUtilises = new Set();
  const ajouterPdf = (dossier, chemin, pdf, prefixeDate) => {
    const b64 = String(pdf.base64||"").split(",").pop();
    if(!b64) return false;
    const date = prefixeDate || (pdf.dateFacture || pdf.dateUpload || "").slice(0,10);
    let base = [date, pdf.fournisseur, pdf.nom].filter(Boolean).map(nomFichier).join("_");
    let nom = `${base}.pdf`, i = 2;
    while(nomsUtilises.has(chemin+"/"+nom)) nom = `${base}_${i++}.pdf`;
    nomsUtilises.add(chemin+"/"+nom);
    dossier.file(nom, b64, {base64:true});
    return true;
  };
  // Un document "de campagne" est retenu si sa date de facture est dans la période,
  // sinon (pas de date de facture) si son année de campagne recoupe la période.
  const docRetenu = (p) => p.dateFacture ? dansPeriode(p.dateFacture) : anneeDansPeriode(p.campagne);
  const typeDe = (p, defaut) => p.typeDoc || defaut;
  const sommaire = []; // [section, élément, nombre]
  const alertes = [];

  // ===== 01 Déclarations officielles =====
  const d01 = racine.folder("01_Declarations_officielles");
  const drs = (data.pdfDocs||[]).filter(p=>p.categorie==="declaration_recolte" && anneeDansPeriode(p.campagne));
  const parcs = (data.pdfDocs||[]).filter(p=>p.categorie==="parcellaire_civc" && anneeDansPeriode(p.campagne));
  drs.forEach(p=>ajouterPdf(d01.folder("Declarations_de_recolte"), "01/dr", p, `${p.campagne}`));
  parcs.forEach(p=>ajouterPdf(d01.folder("Parcellaire_CIVC"), "01/parc", p, `${p.campagne}`));
  sommaire.push(["01 Déclarations officielles","Déclarations de récolte",drs.length],["","Parcellaires CIVC",parcs.length]);
  for(let a=anDebut;a<=anFin;a++){
    if(!drs.some(p=>parseInt(p.campagne)===a)) alertes.push(`Aucune déclaration de récolte jointe pour la campagne ${a}.`);
    if(!parcs.some(p=>parseInt(p.campagne)===a)) alertes.push(`Aucun parcellaire CIVC joint pour la campagne ${a}.`);
  }

  // ===== 02 Vigne =====
  const d02 = racine.folder("02_Vigne");
  // Registre parcellaire (état actuel des parcelles, statut de plantation calculé à la fin de la période)
  const parcs2 = [...(data.parcelles||[])].sort((a,b)=>(a.commune||"").localeCompare(b.commune||"")||(a.nom||"").localeCompare(b.nom||""));
  const statutPlantation = (pc) => {
    const an = parseInt(pc.anneePlantation); if(!an) return "En production";
    const diff = anFin - an; return diff<=0 ? "1ère feuille" : diff===1 ? "2ème feuille" : "En production";
  };
  const surfTot = parcs2.reduce((x,pc)=>x+num(pc.surface),0);
  const surfBio = parcs2.filter(pc=>pc.certification==="BIO").reduce((x,pc)=>x+num(pc.surface),0);
  const surfExpl = [];
  for(let a=anDebut;a<=anFin;a++){ const r=(data.surfacesExploitees||[]).find(x=>x.campagne===String(a)); if(r&&num(r.surface)>0) surfExpl.push(`${a} : ${num(r.surface)} ha`); }
  d02.file("0_Registre_parcellaire.pdf", registre("Registre parcellaire",
    `${parcs2.length} parcelle(s) - ${surfTot.toFixed(4)} ha dont ${surfBio.toFixed(4)} ha BIO`+(surfExpl.length?` - surface exploitée déclarée ${surfExpl.join(", ")}`:""),
    ["Parcelle","Commune","Cépage","Surface (ha)","Certification","Année plantation","Statut","Observations"],
    parcs2.map(pc=>[pc.nom||"-", pc.commune||"-", pc.cepage||"-", pc.surface||"-", pc.certification||"-", pc.anneePlantation||"-", statutPlantation(pc), pc.observations||""]),
    ["Total","","",surfTot.toFixed(4),`BIO : ${surfBio.toFixed(4)} ha`,"","",""]));
  const enConversion = parcs2.filter(pc=>/^C\d/.test(pc.certification||""));
  const nonBio = parcs2.filter(pc=>pc.certification!=="BIO" && !/^C\d/.test(pc.certification||""));
  if(nonBio.length) alertes.push(`Exploitation mixte : ${nonBio.reduce((x,pc)=>x+num(pc.surface),0).toFixed(4)} ha non BIO (${nonBio.map(pc=>pc.nom).join(", ")}) - vérifier la séparation des récoltes.`);
  if(enConversion.length) alertes.push(`Parcelle(s) en conversion : ${enConversion.map(pc=>`${pc.nom} (${pc.certification})`).join(", ")}.`);
  const traits = (data.traitements||[]).filter(t=>dansPeriode(t.date)).sort((a,b)=>(a.date||"").localeCompare(b.date||""));
  const cuTotal = traits.reduce((s,t)=>s+num(t.cuivreTotal),0);
  const lignesTraits = [];
  traits.forEach(t=>{
    const prods = (t.produits||[]).length ? t.produits : [{}];
    const n = prods.length;
    prods.forEach((pr,i)=>{
      const sp = (data.stockProduits||[]).find(x=>x.nom===pr.nom);
      const ligne = [];
      if(i===0) ligne.push(
        {content:t.numero?`N°${t.numero}`:"-", rowSpan:n},
        {content:fmtD(t.date), rowSpan:n},
        {content:String(t.surface||"-"), rowSpan:n});
      ligne.push(pr.nom||"-", doseProduitTxt(pr)||"-", quantiteTotaleProduit(pr, t.surface)||"-",
        [pr.matiereActive||sp?.substanceActive, sp?.nAmm?`AMM ${sp.nAmm}`:""].filter(Boolean).join(" - ")||"-");
      if(i===0) ligne.push(
        {content:t.cuivreTotal?String(t.cuivreTotal):"-", rowSpan:n},
        {content:[t.operateur, t.observations].filter(Boolean).join(" - ")||"", rowSpan:n});
      lignesTraits.push(ligne);
    });
  });
  d02.file("1_Registre_traitements.pdf", registre("Registre des traitements phytosanitaires", `${traits.length} traitement(s) - cuivre total ${(cuTotal/1000).toFixed(3)} kg`,
    ["N°","Date","Surface (ha)","Produit","Dose / ha","Quantité totale","Matière active / N° AMM","Cuivre (g)","Opérateur / observations"],
    lignesTraits,
    ["","","","","","","Total cuivre",`${Math.round(cuTotal)} g`,""]));
  const biodys = (data.biodynamies||[]).filter(b=>dansPeriode(b.date)).sort((a,b)=>(a.date||"").localeCompare(b.date||""));
  d02.file("2_Registre_biodynamie.pdf", registre("Registre biodynamie", `${biodys.length} passage(s)`,
    ["Date","Campagne","Surface (ha)","Préparation","Dose / ha","Quantité totale","Observations"],
    biodys.map(b=>[fmtD(b.date), b.campagne||"-", b.surface||"-", b.produit||"-", doseProduitTxt({dose:b.dose,unite:b.unite||"g"})||"-", quantiteTotaleProduit({dose:b.dose,unite:b.unite||"g"}, b.surface)||"-", b.observations||""])));
  // Amendements : la date est parfois vide -> on retient alors l'année de campagne
  const amends = (data.amendements||[]).filter(a=>a.date ? dansPeriode(a.date) : anneeDansPeriode(a.campagne));
  const nTot = amends.reduce((s,a)=>s+num(a.nTotal),0);
  d02.file("3_Registre_amendements.pdf", registre("Registre des amendements / fertilisation", `${amends.length} apport(s) - azote total ${Math.round(nTot*100)/100} kg N`,
    ["Date","Campagne","Parcelle","Surface (ha)","Produit","Quantité","N total (kg)","N/ha","Observations"],
    amends.map(a=>[fmtD(a.date), a.campagne||"-", a.parcelle||"-", a.surface||"-", a.produit||"-", a.quantite||"-", a.nTotal||"-", a.nParHa||"-", a.observations||""]),
    ["","","","","","Total",String(Math.round(nTot*100)/100),"",""]));
  const docsVigne = (data.pdfDocs||[]).filter(p=>["traitements","biodynamie","amendements"].includes(p.categorie||"traitements") && !p.categorie?.startsWith("oeno_") && docRetenu(p));
  const sousDossierVigne = {calendrier:"Calendriers_prestataires", facture:"Factures", fiche_technique:"Fiches_techniques"};
  let nbDocsVigne = {calendrier:0,facture:0,fiche_technique:0};
  docsVigne.filter(p=>typeDe(p,"calendrier")!=="certificat_bio").forEach(p=>{
    const t = typeDe(p,"calendrier");
    if(ajouterPdf(d02.folder(sousDossierVigne[t]||"Autres"), "02/"+t, p)) nbDocsVigne[t]=(nbDocsVigne[t]||0)+1;
  });
  sommaire.push(["02 Vigne","Registre parcellaire",parcs2.length],["","Registre des traitements",traits.length],["","Registre biodynamie",biodys.length],["","Registre des amendements",amends.length],
    ["","Calendriers prestataires",nbDocsVigne.calendrier],["","Factures (vigne)",nbDocsVigne.facture],["","Fiches techniques (vigne)",nbDocsVigne.fiche_technique]);

  // ===== 03 Vendanges =====
  const d03 = racine.folder("03_Vendanges");
  const vends = (data.vendanges||[]).filter(v=>dansPeriode(v.date)).sort((a,b)=>(a.date||"").localeCompare(b.date||""));
  const destLbl = {maison:"Maison",negoce_total:"Négoce total",negoce_partiel:"Négoce partiel",prestation:"Prestation"};
  const kgTot = vends.reduce((s,v)=>s+num(v.poidsMarcKg),0), hlTot = vends.reduce((s,v)=>s+num(v.volumeHL),0);
  d03.file("1_Registre_vendanges.pdf", registre("Registre des vendanges / pressurages", `${vends.length} marc(s) - ${Math.round(kgTot).toLocaleString("fr-FR")} kg - ${hlTot.toFixed(2)} HL`,
    ["Date","N° marc","Parcelle(s)","BIO","Poids (kg)","Volume (HL)","Cuve réception","Destination","Produits ajoutés (dose, lot)","Observations"],
    vends.map(v=>[fmtD(v.date), v.numeroMarc||"-", nomParcelles(v), estBioVendange(v)?"BIO":"Non", v.poidsMarcKg||"-", v.volumeHL||"-",
      v.cuveReception?nomCuve(v.cuveReception):(v.nouvelleCuveNom||"-"),
      (destLbl[v.destinationMarc||"maison"]||v.destinationMarc)+(v.clientNegoce?` (${v.clientNegoce})`:"")+(v.clientPrestation?` (${v.clientPrestation})`:"")+(v.numeroDAE?` DAE ${v.numeroDAE}`:""),
      (v.produitsAjoutes||[]).map(p=>[p.nom,p.dose,p.lot?`lot ${p.lot}`:""].filter(Boolean).join(" ")).join("\n")||"-",
      v.observations||""]),
    ["","","","Total",String(Math.round(kgTot)),hlTot.toFixed(2),"","","",""]));
  // Apports de raisins par parcelle (cagettes / poids net / marc), regroupés par parcelle avec sous-totaux
  const apps = (data.apportsParcelles||[]).filter(a=>a.date ? dansPeriode(a.date) : anneeDansPeriode(a.campagne));
  const parcDe = (id) => (data.parcelles||[]).find(pc=>pc.id===id);
  const idsParc = [...new Set(apps.map(a=>a.parcelleId))].sort((a,b)=>(parcDe(a)?.nom||"").localeCompare(parcDe(b)?.nom||""));
  const lignesApports = [];
  let kgApports = 0;
  idsParc.forEach(id=>{
    const pc = parcDe(id);
    const liste = apps.filter(a=>a.parcelleId===id).sort((a,b)=>((a.date||"")+(a.heure||"")).localeCompare((b.date||"")+(b.heure||"")));
    const kg = liste.reduce((x,a)=>x+num(a.poidsNet),0); kgApports += kg;
    liste.forEach(a=>lignesApports.push([fmtD(a.date), a.heure||"-", pc?.nom||id||"-", pc?.certification||"-", a.operateur||"-", a.nbCagettes||"-", a.poidsNet?`${Math.round(num(a.poidsNet)).toLocaleString("fr-FR")} kg`:"-", a.numeroMarc||"-", a.notes||""]));
    const surf = num(pc?.surface);
    lignesApports.push([{content:`Sous-total ${pc?.nom||id} : ${Math.round(kg).toLocaleString("fr-FR")} kg${surf>0?` - ${Math.round(kg/surf).toLocaleString("fr-FR")} kg/ha (${surf} ha)`:""}`, colSpan:9, styles:{fontStyle:"bold",fillColor:[238,241,244],textColor:[44,62,80]}}]);
  });
  d03.file("0_Apports_raisins_par_parcelle.pdf", registre("Apports de raisins par parcelle", `${apps.length} apport(s) - ${idsParc.length} parcelle(s) - ${Math.round(kgApports).toLocaleString("fr-FR")} kg`,
    ["Date","Heure","Parcelle","Certif.","Opérateur","Cagettes","Poids net","N° marc","Notes"],
    lignesApports, ["","","","","","Total",`${Math.round(kgApports).toLocaleString("fr-FR")} kg`,"",""]));
  const appsNonBio = apps.filter(a=>parcDe(a.parcelleId)?.certification!=="BIO");
  if(appsNonBio.length) alertes.push(`${appsNonBio.length} apport(s) de raisins provenant de parcelles non BIO sur la période.`);
  const appsSansMarc = apps.filter(a=>!a.numeroMarc);
  if(appsSansMarc.length) alertes.push(`${appsSansMarc.length} apport(s) de raisins sans n° de marc (lien apport -> pressurage incomplet).`);

  const ajouterDocsOeno = (dossier, cat, code) => {
    const n = {facture:0,fiche_technique:0};
    (data.pdfDocs||[]).filter(p=>p.categorie===cat && docRetenu(p) && typeDe(p,"facture")!=="certificat_bio").forEach(p=>{
      const t = typeDe(p,"facture");
      if(ajouterPdf(dossier.folder(t==="fiche_technique"?"Fiches_techniques":"Factures_produits_oenologiques"), code+"/"+t, p)) n[t]=(n[t]||0)+1;
    });
    return n;
  };
  const nV = ajouterDocsOeno(d03, "oeno_vendanges", "03");
  sommaire.push(["03 Vendanges","Apports de raisins par parcelle",apps.length],["","Registre des vendanges",vends.length],["","Factures produits œnologiques",nV.facture],["","Fiches techniques",nV.fiche_technique]);
  const vendNonBio = vends.filter(v=>!estBioVendange(v)).length;
  if(vendNonBio>0) alertes.push(`${vendNonBio} marc(s) de vendange non BIO sur la période (vérifier la séparation des lots).`);

  // ===== 04 Traçabilité chai : mouvements de fûts -> assemblages -> tirages =====
  const d04 = racine.folder("04_Tracabilite_chai");
  const typeMvt = (v) => ({ouillage:"Ouillage",soutirage:"Soutirage",perte:"Perte de volume",remplissage:"Remplissage cuve",batonnage:"Bâtonnage",ajout_produit:"Ajout produit",entonnage:"Entonnage",mutage:"Mutage",distillerie:"Excédents (distillerie)"}[v]||v||"-");
  const mvts = (data.mouvements||[]).filter(m=>dansPeriode(m.date)).sort((a,b)=>(a.date||"").localeCompare(b.date||""));
  const volMvt = (m) => {
    if(m.type==="entonnage") return (m.entonnageFuts||[]).filter(f=>f.futId).map(f=>`${f.futId}: ${f.volume} L`).join("\n") || "-";
    if(m.type==="ouillage" && (m.ouillageDestFuts||[]).some(f=>f.futId)) return (m.ouillageDestFuts||[]).filter(f=>f.futId).map(f=>`${f.futId}: ${f.volume} L`).join("\n");
    if(m.volume) return `${m.volume} L`;
    return m.volumeFut ? `${m.volumeFut} L (vin traité)` : "-";
  };
  const srcMvt = (m) => {
    if(m.type==="entonnage") return [m.entonnageCuveId?nomCuve(m.entonnageCuveId):"", ...(m.entonnageCuves||[]).filter(c=>c.cuveId).map(c=>nomCuve(c.cuveId))].filter(Boolean).join(", ")||"-";
    if(m.type==="distillerie") return (m.distillerieSources||[]).filter(x=>x.id).map(x=>`${x.id} (${x.volume})`).join(", ")||"-";
    return (m.futSource||[]).join(", ")||"-";
  };
  const destMvt = (m) => {
    if(m.type==="entonnage") return (m.entonnageFuts||[]).filter(f=>f.futId).map(f=>f.futId).join(", ")||"-";
    if(m.type==="ouillage" && (m.ouillageDestFuts||[]).some(f=>f.futId)) return (m.ouillageDestFuts||[]).filter(f=>f.futId).map(f=>f.futId).join(", ");
    if(m.type==="mutage") return m.mutageDestId||"-";
    return m.futDest||"-";
  };
  d04.file("1_Mouvements_futs_et_cuves.pdf", registre("Traçabilité - mouvements de fûts et cuves", `${mvts.length} mouvement(s)`,
    ["Date","Type","Source","Destination","Volume","Produit / dosage / lot","Opérateur","Notes"],
    mvts.map(m=>[fmtD(m.date)+(String(m.date||"").length>10?` ${String(m.date).slice(11,16)}`:""), typeMvt(m.type), srcMvt(m), destMvt(m), volMvt(m),
      [m.produit, m.dosage, m.numeroLot?`lot ${m.numeroLot}`:"", m.quantiteProduit?`= ${m.quantiteProduit}`:""].filter(Boolean).join(" - ")||"-", m.operateur||"-", m.notes||""])));
  const asms = (data.assemblages||[]).filter(a=>dansPeriode(a.date)).sort((a,b)=>(a.date||"").localeCompare(b.date||""));
  const srcAsm = (s) => `${s.type==="cuve"?nomCuve(s.id):s.id}: ${s.volume||0} L`;
  d04.file("2_Assemblages.pdf", registre("Traçabilité - assemblages", `${asms.length} assemblage(s)`,
    ["Date","Cuvée","BIO","Sources (fûts / cuves : volume)","Volume total","Cuve d'assemblage","Vers tirage","Retours (dont RI)","Notes"],
    asms.map(a=>{
      const srcs = (a.sources||[]).filter(s=>s.id);
      const retours = [...(a.destRetours||[]),...(a.destRetoursRI||[]).map(r=>({...r,ri:true}))].filter(r=>r.id);
      return [fmtD(a.date), a.nomCuvee||"-", a.isBio?"BIO":"Non", srcs.map(srcAsm).join("\n")||"-",
        `${srcs.reduce((s,x)=>s+num(x.volume),0)} L`, a.cuveAssemblageId?nomCuve(a.cuveAssemblageId):"-",
        a.destTirageId?`${nomCuve(a.destTirageId)}: ${a.destTirageVol||0} L`:"-",
        retours.map(r=>`${r.id.startsWith("cuve_")?nomCuve(r.id.replace("cuve_","")):r.id}: ${r.volume||0} L${r.ri?" (RI)":""}`).join("\n")||"-", a.notes||""];
    })));
  const tirs = (data.tirages||[]).filter(t=>dansPeriode(t.date)).sort((a,b)=>(a.date||"").localeCompare(b.date||""));
  d04.file("3_Tirages.pdf", registre("Traçabilité - tirages", `${tirs.length} tirage(s)`,
    ["Date","Cuvée","Millésime","BIO","Origine du vin","Volume vin (L)","Produits œnologiques (qté, lot)","Bouteilles (lot)","Opérateur"],
    tirs.map(t=>{
      const fmt75 = t.typeProduit==="ratafia"?"50cl":"75cl";
      const prods = (t.produitsOeno||[]).length
        ? t.produitsOeno.map(p=>[p.nom, p.quantite?`${p.quantite} ${p.unite||""}`:"", p.lot?`lot ${p.lot}`:""].filter(Boolean).join(" ")).join("\n")
        : (t.levainLevureNom ? `Levain : ${t.levainLevureNom}${t.levainLot?` lot ${t.levainLot}`:""}` : "-");
      const origine = [t.cuveSourceId?nomCuve(t.cuveSourceId):"", ...(t.futsSources||[]).map(f=>`${f}${t.futsSourcesVolumes?.[f]?` (${t.futsSourcesVolumes[f]} L)`:""}`)].filter(Boolean).join("\n")||"-";
      const btl = [[t.qte75,fmt75,t.lot75],[t.qteMagnum,"Magnum",t.lotMagnum],[t.qteJeroboam,"Jéroboam",t.lotJeroboam]].filter(([q])=>num(q)>0).map(([q,f,l])=>`${q} x ${f}${l?` (lot ${l})`:""}`).join("\n")||"-";
      return [fmtD(t.date), t.cuvee||"-", t.millesime||"-", t.isBio?"BIO":"Non", origine, t.volumeTotal||"-", prods, btl, t.operateur||"-"];
    })));
  const nT = ajouterDocsOeno(d04, "oeno_tirages", "04t");
  const nM = ajouterDocsOeno(d04, "oeno_mouvements", "04m");
  sommaire.push(["04 Traçabilité chai","Mouvements de fûts et cuves",mvts.length],["","Assemblages",asms.length],["","Tirages",tirs.length],
    ["","Factures produits œnologiques",nT.facture+nM.facture],["","Fiches techniques",nT.fiche_technique+nM.fiche_technique]);
  const tirSansProd = tirs.filter(t=>!(t.produitsOeno||[]).length && !t.levainLevureNom).length;
  if(tirSansProd>0) alertes.push(`${tirSansProd} tirage(s) sans produit œnologique renseigné.`);

  // ===== 05 Certificats bio fournisseurs (toutes rubriques confondues) =====
  const d05 = racine.folder("05_Certificats_bio_fournisseurs");
  // Retenu si le certificat couvre au moins une partie de la période
  const certifs = (data.pdfDocs||[]).filter(p=>p.typeDoc==="certificat_bio" && (
    p.dateValidite ? (p.dateValidite>=debut && parseInt(p.campagne||"0")<=anFin) : anneeDansPeriode(p.campagne)));
  let nbCertifs = 0;
  certifs.forEach(p=>{ if(ajouterPdf(d05, "05", p, p.dateValidite?`valide_${p.dateValidite}`:"")) nbCertifs++; });
  sommaire.push(["05 Certificats bio fournisseurs","Certificats",nbCertifs]);
  const fournisseursUtilises = [...new Set((data.stockProduits||[]).map(sp=>(sp.fournisseur||"").trim()).filter(Boolean))];
  const sansCertif = fournisseursUtilises.filter(f=>!certifs.some(c=>(c.fournisseur||"").trim().toLowerCase()===f.toLowerCase()));
  if(sansCertif.length) alertes.push(`Fournisseurs sans certificat bio sur la période : ${sansCertif.join(", ")}.`);
  const expires = certifs.filter(c=>c.dateValidite && c.dateValidite<fin);
  if(expires.length) alertes.push(`Certificat(s) expirant avant la fin de la période : ${expires.map(c=>`${c.fournisseur||c.nom} (${fmtD(c.dateValidite)})`).join(", ")}.`);

  // ===== 06 Factures du stock produits (onglet Vigne > Stock Produits) =====
  const factStock = [...(data.pdfFactures||[]).filter(f=>dansPeriode(f.dateUpload)),
    ...(data.pdfDocs||[]).filter(p=>p.categorie==="stock_produits" && p.typeDoc!=="certificat_bio" && docRetenu(p))];
  if(factStock.length){
    const d06 = racine.folder("06_Factures_stock_produits");
    factStock.forEach(f=>ajouterPdf(d06, "06", f));
  }
  sommaire.push(["06 Factures stock produits","Factures / BL (date d'ajout)",factStock.length]);

  // ===== 07 Analyses de laboratoire =====
  const anas = (data.analyses||[]).filter(a=>dansPeriode(a.date)).sort((a,b)=>String(a.date).localeCompare(String(b.date)) || String(a.futId).localeCompare(String(b.futId)));
  const bulletinsLabo = (data.pdfDocs||[]).filter(p=>p.categorie==="analyses_labo" && dansPeriode(p.dateFacture||p.dateUpload));
  if(anas.length || bulletinsLabo.length){
    const d07 = racine.folder("07_Analyses_laboratoire");
    const vA = (a,k) => a.bruts?.[k] || (a.valeurs?.[k]!=null ? String(a.valeurs[k]) : "-");
    const stLbl = {pas_faite:"Pas faite", en_cours:"En cours", tres_avancee:"Très avancée", terminee:"Terminée"};
    d07.file("Registre_analyses.pdf", registre("Registre des analyses de laboratoire", `${anas.length} analyse(s)`,
      ["Date","Fût / cuve","Laboratoire / type","N° rapport","Acidité totale","pH","Acidité volatile","SO2 total (mg/L)","Acide malique (g/L)","Autres valeurs","Malo","FA","Commentaires"],
      anas.map(a=>[fmtD(a.date), String(a.futId||"").startsWith("cuve_")?nomCuve(String(a.futId).slice(5)):(a.futId||"-"), [a.labo, a.type].filter(Boolean).join(" - ")||"-", a.rapport||"-",
        vA(a,"at"), vA(a,"ph"), vA(a,"av"), vA(a,"so2t"), vA(a,"malique"),
        Object.keys(a.valeurs||{}).filter(k=>!["at","ph","av","so2t","malique"].includes(k)).map(k=>`${infoParam(k,a).lbl.replace(/₂/g,"2")} ${vA(a,k)}`).join(" ; ")||"-",
        stLbl[a.statutManuel||a.statutLabo]||"-", (STATUTS_FA[a.statutFaManuel||a.statutFaLabo]||{}).lbl||"-", (a.commentaires||[]).join(" ")||"-"])));
    bulletinsLabo.forEach(p=>ajouterPdf(d07.folder("Bulletins_laboratoire"), "07", p, String(p.dateFacture||"").slice(0,10)));
  }
  sommaire.push(["07 Analyses de laboratoire","Analyses (registre)",anas.length],["","Bulletins du laboratoire (PDF)",bulletinsLabo.length]);

  // ===== 00 Sommaire =====
  const doc = new jsPDF({unit:"mm", format:"a4"});
  doc.setFont("helvetica","bold"); doc.setFontSize(18); doc.setTextColor(44,62,80);
  doc.text(propre(`${nomDomaine}`), 14, 20);
  doc.setFontSize(13); doc.text("Dossier d'audit Agriculture Biologique", 14, 28);
  doc.setFont("helvetica","normal"); doc.setFontSize(10); doc.setTextColor(120,110,90);
  doc.text(`Période ${periodeTxt} - généré le ${fmtD(new Date().toISOString())}`, 14, 35);
  autoTable(doc, {
    startY: 42, head:[["Dossier","Élément","Nombre"]], body: sommaire.map(r=>r.map(x=>propre(String(x)))),
    styles:{fontSize:9, cellPadding:2}, headStyles:{fillColor:[245,232,204], textColor:[122,82,0]},
    columnStyles:{2:{halign:"right", cellWidth:22}}, margin:{left:14,right:14},
  });
  let y = doc.lastAutoTable.finalY + 10;
  doc.setFont("helvetica","bold"); doc.setFontSize(11); doc.setTextColor(alertes.length?196:45, alertes.length?120:106, 0);
  doc.text(alertes.length ? "Points à vérifier avant l'audit" : "Aucun point d'alerte détecté", 14, y); y += 6;
  doc.setFont("helvetica","normal"); doc.setFontSize(9); doc.setTextColor(60,50,30);
  alertes.forEach(a=>{
    const lignes = doc.splitTextToSize(propre("- "+a), 180);
    if(y + lignes.length*4.5 > 285){ doc.addPage(); y = 20; }
    doc.text(lignes, 14, y); y += lignes.length*4.5 + 1;
  });
  racine.file("00_Sommaire.pdf", doc.output("arraybuffer"));

  const blob = await zip.generateAsync({type: typeof window!=="undefined" ? "blob" : "nodebuffer", compression:"DEFLATE"});
  return { blob, nomFichier:`${nomRacine}.zip`, sommaire, alertes };
};


export default function App() {
  const [appError, setAppError] = useState(null);
  const [tonneaux,      setTonneaux]      = useState(INIT_TONNEAUX);
  const [mouvements,    setMouvements]    = useState([]);
  const [degustations,  setDegustations]  = useState(INIT_DEGUSTATIONS);
  const [degustateurs,  setDegustateurs]  = useState(["Flavien","Sébastien","Ricardo","Julien","Clément","Thib","Arthur","Gas'"].map(n=>({nom:n,actif:true})));
  const [editingDeg,    setEditingDeg]    = useState(false);
  const [degDraft,      setDegDraft]      = useState([]);

  const [view,        setView]        = useState(getInitialView);
  const [firebaseLoaded, setFirebaseLoaded] = useState(false);
  const [selectedFut, setSelectedFut] = useState(()=>getInitialUrlParam("fut"));
  const [ficheTab,    setFicheTab]    = useState("historique");
  const [searchFut,   setSearchFut]   = useState("");
  const [filterDenom,      setFilterDenom]      = useState("");
  const [filterStatut,     setFilterStatut]     = useState("");
  const [filterStockLieu,  setFilterStockLieu]  = useState("");
  const [filterStockCuvee, setFilterStockCuvee] = useState("");
  const [riRequis,         setRiRequis]         = useState([]);
  const [degresRatafia,    setDegresRatafia]     = useState([]);
  const [surfacesExploitees, setSurfacesExploitees] = useState([]);
  const [showRiForm,       setShowRiForm]       = useState(false);
  const [showDegreRatafiaForm, setShowDegreRatafiaForm] = useState(false);
  const [degreRatafiaForm, setDegreRatafiaForm] = useState("18");
  const [showBulkDateForm, setShowBulkDateForm] = useState(false);
  const [bulkDateForm, setBulkDateForm] = useState({session:"",date:""});
  const [showRiDetail,     setShowRiDetail]      = useState(false);
  const [riForm,           setRiForm]           = useState({annee:new Date().getFullYear().toString(),volumeHL:""});
  const [stockTab,         setStockTab]         = useState("champagne");
  const [lotAction,        setLotAction]        = useState(null);
  const [editingLot,       setEditingLot]        = useState(null);
  const [editingAssemblage, setEditingAssemblage] = useState(null);
  const [divPreview,       setDivPreview]        = useState(null);
  const [lotEditForm,      setLotEditForm]       = useState(null);
  const [showSortieForm,   setShowSortieForm]   = useState(false);
  const [coiffesStock,     setCoiffesStock]     = useState([]);
  const [coiffesCRD,       setCoiffesCRD]       = useState(0);
  const [coiffesExport,    setCoiffesExport]     = useState(0);
  const [showCoiffesForm,  setShowCoiffesForm]   = useState(false);
  const [showHistSorties,  setShowHistSorties]   = useState(false);
  const [showHistCoiffes,  setShowHistCoiffes]   = useState(true);
  const [coiffesForm,      setCoiffesForm]       = useState({type:"CRD",qte:"",operation:"achat"});
  const [sortieForm,       setSortieForm]       = useState({lotId:"",date:new Date().toISOString().slice(0,10),qte:"",notes:""});
  const [filterStockStatut,setFilterStockStatut]= useState("");
  const [filterStockFormat, setFilterStockFormat] = useState("");
  const [filterStock15,    setFilterStock15]    = useState("");
  const [filterStockBio,   setFilterStockBio]   = useState(""); // "" | "bio" | "nonbio"
  const [mvtGroupesOuverts, setMvtGroupesOuverts] = useState([]);
  const [anciensVinsOuverts, setAnciensVinsOuverts] = useState([]);
  // Archivage des dégustations par période + comparaison de deux sessions
  const [showArchiveDeg,  setShowArchiveDeg]  = useState(false);
  const [archDegDu,       setArchDegDu]       = useState(()=>(new Date().getFullYear()-1)+"-01-01");
  const [archDegAu,       setArchDegAu]       = useState(()=>(new Date().getFullYear()-1)+"-12-31");
  const [voirArchivesDeg, setVoirArchivesDeg] = useState(false);
  // Analyses de laboratoire (page Analyses)
  const [analyses,         setAnalyses]         = useState([]);
  const [reglagesAnalyses, setReglagesAnalyses] = useState([]);
  const [anaCamp,          setAnaCamp]          = useState(null);
  const [anaOnglet,        setAnaOnglet]        = useState("suivi");   // suivi | liste
  const [anaMode,          setAnaMode]          = useState(null);      // malo | fa | av | so2 | p:<paramètre> (null = d'après le dernier bulletin)
  const [anaFiltreStatut,  setAnaFiltreStatut]  = useState("");
  const [anaAlertesSeul,   setAnaAlertesSeul]   = useState(false);
  const [anaPleins,        setAnaPleins]        = useState(false);
  const [anaRecherche,     setAnaRecherche]     = useState("");
  const [anaDate,          setAnaDate]          = useState("");   // date d'analyse choisie ("" = toutes)
  const [anaTri,           setAnaTri]           = useState("fut");
  const [importAna,        setImportAna]        = useState(null);
  const [importAnaEnCours, setImportAnaEnCours] = useState(false);
  const [showSaisieAna,    setShowSaisieAna]    = useState(false);
  const [showSeuilsAna,    setShowSeuilsAna]    = useState(false);
  const ANA_FORM_VIDE = {futId:"", date:new Date().toISOString().slice(0,10), labo:"", rapport:"", at:"", ph:"", av:"", so2l:"", so2t:"", malique:"", lactique:"", sucres:"", densite:"", tav:"", type:"", statut:"", statutFa:"", commentaire:""};
  const [anaForm,          setAnaForm]          = useState(ANA_FORM_VIDE);
  const [showCompareDeg,  setShowCompareDeg]  = useState(false);
  const [cmpSessA,        setCmpSessA]        = useState("");
  const [cmpSessB,        setCmpSessB]        = useState("");
  const [cmpTousFuts,     setCmpTousFuts]     = useState(false);
  const [cmpTri,          setCmpTri]          = useState("delta"); // delta | fut | noteB
  // Import Excel de traçabilité : null (fermé) | {etape:"choix"|"apercu", annee, analyse, remplacer, nommer, filtre}
  const [importTrac,      setImportTrac]      = useState(null);
  // Palmarès des fûts (page Dégustation)
  const [showPalmares,    setShowPalmares]    = useState(false);
  const [palmTri,         setPalmTri]         = useState("moy");      // moy | boise | longueur
  const [palmOrdre,       setPalmOrdre]       = useState("desc");
  const [palmMinCamp,     setPalmMinCamp]     = useState(1);
  const [palmCamps,       setPalmCamps]       = useState([]);   // campagnes retenues pour le palmarès ([] = toutes)
  const [palmTonnelier,   setPalmTonnelier]   = useState("");   // "" = tous les tonneliers
  const [palmPleins,      setPalmPleins]      = useState(false); // fûts dont la liste "Anciens vins" est dépliée // groupes de mouvements dépliés dans la liste
  const [groupByStock,     setGroupByStock]     = useState(["cuvee"]);
  const [filterTirageAnnee, setFilterTirageAnnee] = useState("");
  const [showTotauxDetail, setShowTotauxDetail] = useState(false);
  const [filterAppellation, setFilterAppellation] = useState("");
  const [filterOp,         setFilterOp]         = useState("");
  const [filterDegFut,     setFilterDegFut]     = useState("");
  const [filterDegCuvee,   setFilterDegCuvee]   = useState("");
  const [filterDegFabric,  setFilterDegFabric]  = useState("");
  const [filterDegVolMin,  setFilterDegVolMin]  = useState("");
  const [filterDegVolMax,  setFilterDegVolMax]  = useState("");
  const [filterDegNote,    setFilterDegNote]    = useState("");
  const [filterFut,   setFilterFut]   = useState("");
  const [filterMvtType, setFilterMvtType] = useState('');
  const [filterMvtAnnee, setFilterMvtAnnee] = useState(() => new Date().getFullYear().toString());
  const [ficheHistoAnnee, setFicheHistoAnnee] = useState(()=>new Date().getFullYear().toString());
  const [ficheDegAnnee, setFicheDegAnnee] = useState(()=>new Date().getFullYear().toString());
  const [ficheDegSession, setFicheDegSession] = useState("");
  const [filterDegAnnee, setFilterDegAnnee] = useState(()=>new Date().getFullYear().toString());
  const [filterDegSessionG, setFilterDegSessionG] = useState("");
  const [mouvementsClotures, setMouvementsClotures] = useState([]);
  const [editingMvt, setEditingMvt] = useState(null);
  const [showMvtForm, setShowMvtForm] = useState(false);
  const [showDegForm, setShowDegForm] = useState(false);
  const [showImport,  setShowImport]  = useState(false);
  const [showReset,    setShowReset]    = useState(false);
  const [showEditDeg,  setShowEditDeg]  = useState(false);
  const [showCampForm, setShowCampForm] = useState(false);
  const [showTirageForm,     setShowTirageForm]     = useState(false);
  const [showDegorgeForm,   setShowDegorgeForm]   = useState(false);
  const [traitements,      setTraitements]       = useState([]);
  const [stockProduits,    setStockProduits]     = useState([]);
  const [stockBouteilles,  setStockBouteilles]  = useState([]);
  const [showStockProdForm,setShowStockProdForm] = useState(false);
  const [editingStockProd, setEditingStockProd]  = useState(null);
  const [showImportBL,     setShowImportBL]      = useState(false);
  const [importBLResult,   setImportBLResult]    = useState([]);
  const [importBLLoading,  setImportBLLoading]   = useState(false);
  const PRODUIT_EMPTY = {nom:"",nAmm:"",substanceActive:"Cuivre",teneurCuivre:"",teneurAzote:"",categorie:"traitement",unite:"kg",stockActuel:"",fournisseur:"",observations:""};
  const [produitForm,      setProduitForm]       = useState(PRODUIT_EMPTY);
  const [surfaceCalcul,    setSurfaceCalcul]     = useState("9.30");
  // teneurCuivre = g de cuivre metal par kg ou par L de produit
  // Ex: Bouillie Bordelaise 20% cuivre = 200g/kg
  const CATALOGUE_PRODUITS = [
    {nom:"Bouillie Bordelaise RSR Disperss NC",nAmm:"9800474",substanceActive:"Cuivre",teneurCuivre:200,unite:"kg",fournisseur:""},
    {nom:"Nordox 75 WG",nAmm:"2010130",substanceActive:"Cuivre",teneurCuivre:750,unite:"kg",fournisseur:""},
    {nom:"Champ Flo Ampli",nAmm:"2000517",substanceActive:"Cuivre",teneurCuivre:300,unite:"L",fournisseur:"Nufarm"},
    {nom:"Microthiol Special Disperss",nAmm:"9800245",substanceActive:"Soufre",teneurCuivre:0,unite:"kg",fournisseur:""},
    {nom:"Heliosoufre",nAmm:"9000222",substanceActive:"Soufre",teneurCuivre:0,unite:"L",fournisseur:""},
    {nom:"Pyrevert",nAmm:"2080038",substanceActive:"Autre",teneurCuivre:0,unite:"L",fournisseur:"Valagro"},
  ];
  const [amendements,      setAmendements]       = useState([]);
  const [showTraitForm,    setShowTraitForm]     = useState(false);
  const [editingTrait,     setEditingTrait]      = useState(null);
  const [filterTraitAn,    setFilterTraitAn]     = useState(new Date().getFullYear().toString());
  const [vigneTab,         setVigneTab]          = useState("traitements");
  const [campagnesClosees, setCampagnesClosees]  = useState([]);
  const [pdfDocs,          setPdfDocs]          = useState([]);
  const [uploadingPdf,     setUploadingPdf]     = useState(false);
  // Formulaire d'ajout de document (calendrier / facture / certificat bio) dans l'onglet Vigne
  const DOC_FORM_EMPTY = { file:null, typeDoc:"calendrier", nom:"", fournisseur:"", dateValidite:"" };
  const [docForm,          setDocForm]          = useState(null);
  const [filterTypeDoc,    setFilterTypeDoc]    = useState("tous");
  // Formulaire d'ajout de facture de produits oenologiques (Vendanges / Tirages / Mouvements)
  const [oenoForm,         setOenoForm]         = useState(null);
  const [filtreAppAjoutProduit, setFiltreAppAjoutProduit] = useState(null); // null = tous, sinon appellation (ex. "vins_clairs_2026")
  // Dossier audit bio : période choisie manuellement
  const [auditDebut,       setAuditDebut]       = useState(()=>new Date().getFullYear()+"-01-01");
  const [auditFin,         setAuditFin]         = useState(()=>new Date().toISOString().slice(0,10));
  const [auditEnCours,     setAuditEnCours]     = useState(false);
  const [auditResultat,    setAuditResultat]    = useState(null);
  const [filtreTypeOeno,   setFiltreTypeOeno]   = useState({}); // { vendanges:"tous", tirages:"facture", ... }
  const [pdfFactures,      setPdfFactures]      = useState([]);
  // Onglet Justificatifs
  const [justDom,          setJustDom]          = useState("");
  const [justCat,          setJustCat]          = useState("");
  const [justType,         setJustType]         = useState("");
  const [justCamp,         setJustCamp]         = useState("");
  const [justFourn,        setJustFourn]        = useState("");
  const [justRecherche,    setJustRecherche]    = useState("");
  const [justVue,          setJustVue]          = useState("liste");   // liste | fournisseurs
  const [justForm,         setJustForm]         = useState(null);
  const [justZip,          setJustZip]          = useState(false);
  const [justVerifOuvert,  setJustVerifOuvert]  = useState(false);  // encadré « À vérifier » replié par défaut
  const [justVerifCamp,    setJustVerifCamp]    = useState("");
  const [justVerifTout,    setJustVerifTout]    = useState(false);
  const [stockFact,        setStockFact]        = useState(null);   // facture lue pour ajouter ses quantités au stock
  const [biodynamies,      setBiodynamies]       = useState([]);
  const [showBiodyForm,    setShowBiodyForm]     = useState(false);
  const [editingBiody,     setEditingBiody]      = useState(null);
  const [showAmendForm,    setShowAmendForm]     = useState(false);
  const [editingAmend,     setEditingAmend]      = useState(null);
  const [biodyForm,        setBiodyForm]         = useState({campagne:new Date().getFullYear().toString(),date:"",surface:"",produit:"",dose:"",unite:"g",observations:""});
  const [amendForm,        setAmendForm]         = useState({campagne:new Date().getFullYear().toString(),parcelle:"",date:"",surface:"",produit:"",quantite:"",nTotal:"",nParHa:"",observations:"",teneurAzote:""});
  const TRAIT_EMPTY = {
    campagne: new Date().getFullYear().toString(),
    numero: "",
    date: "",
    surface: "",
    operateur: "",
    produits: [],
    cuivreTotal: "",
    observations: "",
    type: "traitement",
  };
  const [traitForm, setTraitForm] = useState(TRAIT_EMPTY);
  const [traitProduit, setTraitProduit] = useState({nom:"", dose:"", unite:"kg", matiereActive:"", teneurCuivre:"", cuivre:""});
  const [showTraitProduit, setShowTraitProduit] = useState(false);
  const [editingDegorge,    setEditingDegorge]    = useState(null);
  const [degorgements,      setDegorgements]      = useState([]);
  const [showStockMvtForm,  setShowStockMvtForm]  = useState(false);
  const [showCloture,       setShowCloture]       = useState(false);
  const [clotures,          setClotures]          = useState([]);
  const LIEUX_STOCK = ["Domaine", "Lorain Champagnisation", "Epernay"];
  const FORMATS = [{key:"75", label:"Bouteille 75cl", vol:0.75}, {key:"magnum", label:"Magnum 1.5L", vol:1.5}, {key:"jeroboam", label:"Jeroboam 3L", vol:3.0}];
  const STATUTS_BOUTEILLES = ["Sur latte / Sur pointe", "En cours de degorgement", "Degorge", "Habille CRD", "Habille Export"];
  const STATUTS_MOUVEMENT = ["Sur latte / Sur pointe", "En cours de degorgement", "Degorge"];
  const STATUTS_HABILLAGE = ["Habille CRD", "Habille Export"];
  // Statuts "Mouvement" (avant habillage) selon le type de produit :
  // Champagne suit Sur latte -> Degorgement -> Degorge ; Coteaux/Ratafia n'ont qu'un seul palier avant habillage.
  const getStatutsMouvement = (typeProduit) => ["coteaux_blanc","coteaux_rouge","ratafia"].includes(typeProduit) ? ["En vieillissement"] : STATUTS_MOUVEMENT;
  // Statut de depart requis avant de pouvoir "Diviser" (habiller) un lot
  const getPreHabillageStatut = (typeProduit) => ["coteaux_blanc","coteaux_rouge","ratafia"].includes(typeProduit) ? "En vieillissement" : "Degorge";
  // Statuts d'habillage disponibles selon le type de produit ET le format (pour Ratafia, depend du format)
  const getStatutsHabillage = (typeProduit, format) => {
    if(typeProduit==="ratafia") return format==="Jeroboam" ? ["Habillage neutre 3L"] : ["Habillage neutre 50cl"];
    if(typeProduit==="coteaux_blanc"||typeProduit==="coteaux_rouge") return ["Habille Neutre","Habille Vignette CRD"];
    return STATUTS_HABILLAGE; // champagne
  };
  // Type de coiffe a deduire du stock pour un habillage donne (null = pas de gestion de stock, ex. habillage neutre coteaux)
  const getTypeCoiffeHabillage = (typeProduit, statutChoisi, format) => {
    if(typeProduit==="ratafia") return statutChoisi==="Habillage neutre 3L" ? "Neutre 3L" : "Neutre 50cl";
    if(typeProduit==="coteaux_blanc"||typeProduit==="coteaux_rouge") {
      return statutChoisi==="Habille Vignette CRD" ? "Vignette CRD Coteaux" : null; // Neutre : pas de coiffe a gerer
    }
    // Champagne
    return statutChoisi==="Habille CRD"
      ? "CRD"+(format==="Magnum"?" Magnum":format==="Jeroboam"?" Jeroboam":"")
      : "Export"+(format==="Jeroboam"?" Jeroboam":""); // Export : 75cl et Magnum partagent le meme stock
  };
  const STATUTS_AUTRES = ["En vieillissement", "Habille"];
  const TOUS_STATUTS_POSSIBLES = [...STATUTS_BOUTEILLES, "En vieillissement", "Habille Neutre", "Habille Vignette CRD", "Habillage neutre 50cl", "Habillage neutre 3L"];
  const getStatuts = (type) => ["coteaux_blanc","coteaux_rouge","ratafia"].includes(type) ? STATUTS_AUTRES : STATUTS_BOUTEILLES;
  const LIEU_COLORS = {"Domaine":{bg:"#d4edda",color:"#1a7a40"},"Lorain Champagnisation":{bg:"#d4e8f8",color:"#185FA5"},"Epernay":{bg:"#E8E0D0",color:"#c47800"}};
  const STATUT_COLORS = {"Sur latte / Sur pointe":{bg:"#e8f0fb",color:"#185FA5"},"En cours de degorgement":{bg:"#fff3cd",color:"#c47800"},"Degorge":{bg:"#d4f0dd",color:"#1a7a40"},"Habille CRD":{bg:"#e8d4f8",color:"#6a2d8a"},"Habille Export":{bg:"#f8d4e8",color:"#8a2d6a"},"En vieillissement":{bg:"#f0e8d4",color:"#7a5200"},"Habille Neutre":{bg:"#e8f0e8",color:"#2d6a00"},"Habille Vignette CRD":{bg:"#d4e8f8",color:"#185FA5"},"Habillage neutre 50cl":{bg:"#f5e8d4",color:"#8B5200"},"Habillage neutre 3L":{bg:"#ead4f5",color:"#6a2d8a"}};
  const DEGORGE_EMPTY = {
    lotId: "", date:"", operateur:"",
    lieuDepart:"Domaine", lieuArrivee:"Lorain Champagnisation",
    statut:"En cours de degorgement",
    dosageLiqueur:"", descriptionDosage:"",
    pertes:"0", notes:"", qte:"",
  };
  const [degorgeForm, setDegorgeForm] = useState(DEGORGE_EMPTY);
  const CLOTURE_EMPTY = {
    date: new Date().toISOString().slice(0,7),
    operateur:"",
    lignes:[],
    notes:"",
    importCsv:"",
  };
  const [clotureForm, setClotureForm] = useState(CLOTURE_EMPTY);
  const [showVendangeForm,  setShowVendangeForm]  = useState(false);
  const [filterVendangeAn,  setFilterVendangeAn]  = useState(()=>new Date().getFullYear().toString());
  const [editingVendange,  setEditingVendange]  = useState(null);
  const [vendanges,        setVendanges]        = useState([]);
  const [parcelles,        setParcelles]        = useState([]);
  const [showParcelleForm, setShowParcelleForm] = useState(false);
  const [editingParcelle,  setEditingParcelle]  = useState(null);
  const [parcelleForm,     setParcelleForm]     = useState({nom:"",cepage:"",certification:"BIO",surface:"",commune:"",observations:"",anneePlantation:""});
  const [cuvesCuverie,     setCuvesCuverie]     = useState([]);
  const [showCuverieForm,  setShowCuverieForm]  = useState(false);
  const [editingCuverie,   setEditingCuverie]   = useState(null);
  const CUVERIE_EMPTY = {nom:"",type:"debourbage",volumeHL:"",contenuActuelHL:"0",notes:""};
  const [cuverieForm,      setCuverieForm]      = useState(CUVERIE_EMPTY);
  const [tonneauxTab,      setTonneauxTab]      = useState(()=>getInitialUrlParam("tab")||"futscuves");
  const [showDivisionForm, setShowDivisionForm] = useState(false);
  const [divisionFut,      setDivisionFut]      = useState(null);
  const [divisionForm,     setDivisionForm]     = useState({volAOC:"",volRI:""});
  const VENDANGE_EMPTY = {
    annee: new Date().getFullYear().toString(),
    date: new Date().toISOString().slice(0,10),
    heure: "",
    parcelleId: "",
    parcelleIds: [],
    cuveeCreee: "",
    operateur: "",
    numeroMarc: "",
    volumeRecolte: "",
    volumeHL: "",
    poidsMarcKg: "",
    degreePotentiel: "",
    acidite: "",
    so2: "",
    ph: "",
    observations: "",
    cuveReception: "",
    nouvelleCuveNom: "",
    nouvelleCuveVolume: "",
    produitsAjoutes: [],
    destinationMarc: "maison",
    kgVendusNegoce: "",
    numeroDAE: "",
    clientPrestation: "",
    clientNegoce: "",
    typePressoir: "",
    presseAilleurs: false,
    lieuPressurage: "",
    declasseNonBio: false,
  };
  const [vendangeForm, setVendangeForm] = useState(VENDANGE_EMPTY);
  const [rendementsAnnuels, setRendementsAnnuels] = useState([]);
  const [apportsParcelles, setApportsParcelles] = useState([]);
  const [showApportForm, setShowApportForm] = useState(null); // parcelleId
  const [apportForm, setApportForm] = useState({date:new Date().toISOString().slice(0,10),operateur:'',nbCagettes:'',poidsNet:'',campagne:new Date().getFullYear().toString(),notes:'',numeroMarc:''});
  const [editingApport, setEditingApport] = useState(null);
  const [pdfDestFilter, setPdfDestFilter] = useState("");
  const [pdfClientFilter, setPdfClientFilter] = useState("");
  const [showApportsPanel, setShowApportsPanel] = useState({});
  const [showRendementForm, setShowRendementForm] = useState(false);
  const [reserveRI, setReserveRI] = useState({volumeKg:86110});
  const [showReserveRIForm, setShowReserveRIForm] = useState(false);
  const [showParcellesList, setShowParcellesList] = useState(true);
  const [rendementForm, setRendementForm] = useState({annee:new Date().getFullYear().toString(),rendementAutorise:"",surface:"",reserveRI:""});
  const [showProduitVendange, setShowProduitVendange] = useState(false);
  const [produitVendangeForm, setProduitVendangeForm] = useState({nom:"",dose:"",lot:"",date:""});
  const [editingTirage,  setEditingTirage]  = useState(null);
  const [tirages,        setTirages]        = useState([]);
  const [assemblages, setAssemblages] = useState([]);
  const [showAssemblageForm, setShowAssemblageForm] = useState(false);
  const [showCuveHistorique, setShowCuveHistorique] = useState(null);
  const [showCuveHistAnnee, setShowCuveHistAnnee] = useState(()=>new Date().getFullYear().toString());
  const [showPlanChai, setShowPlanChai] = useState(false);
  const [assemblageForm, setAssemblageForm] = useState({nomCuvee:"",date:new Date().toISOString().slice(0,10),sources:[{type:"tonneau",id:"",volume:""}],cuveAssemblageId:"",destTirageId:"",destTirageVol:"",destRetours:[{id:"",volume:""}],destRetoursRI:[{id:"",volume:""}],notes:""});
  const TIRAGE_EMPTY = {
    date: new Date().toISOString().slice(0,10),
    operateur: "",
    typeProduit: "champagne",
    cuvee: "",
    millesime: "",
    cuveSourceId: "",
    futsSources: [],
    futsSourcesVolumes: {},
    volumeTotal: "",
    levainEau: "",
    levainVin: "",
    levainLevure: "",
    levainLevureNom: "",
    levainLot: "",
    produitsOeno: [],   // [{nom, lot, quantite, unite}] - n'impacte pas le volume tiré
    qte75: "",
    lot75: "",
    qteMagnum: "",
    lotMagnum: "",
    qteJeroboam: "",
    lotJeroboam: "",
    // Cuve de stockage apres assemblage
    cuveDestMode: "existante",  // "existante" ou "nouvelle"
    cuveDestId: "",             // id cuve existante
    nouvelleCuveId: "",         // id nouvelle cuve
    nouvelleCuveVolume: "",     // capacite nouvelle cuve
    notes: "",
    isBio: false,
  };
  const [tirageForm, setTirageForm] = useState(TIRAGE_EMPTY);
  const [campFutId,    setCampFutId]    = useState(null);
  const [campagnes,    setCampagnes]    = useState([]);
  const [campForm,     setCampForm]     = useState({annee:"", denomination:"", millesime:"", notes:""});
  const [editingNote,  setEditingNote]  = useState(null);
  const [editNoteForm, setEditNoteForm] = useState({boise:"",longueur:"",noteG:"",commentaire:"",date:""});
  const [showFutForm, setShowFutForm] = useState(false);
  const [editingFut,  setEditingFut]  = useState(null); // null=ajout, objet=édition
  const [importText,  setImportText]  = useState("");
  const [importMsg,   setImportMsg]   = useState("");

  // Fût / Cuve form
  const EMPTY_FUT = { id:"", appellation:"", denomination:"", millesime:"2025", volume:"", tonnelier:"", grain:"", chauffe:"", anneeFut:"", modele:"", origine:"", certif:"BIO", statut:"actif", contenuActuel:"", volumeRI:"0", marc:"", commentaire:"" };
  const [futForm, setFutForm] = useState(EMPTY_FUT);

  // Mouvement form
  const [mvtForm, setMvtForm] = useState({
    type:"ouillage", date:new Date().toISOString().slice(0,16),
    operateur:"", futSource:[], futDest:"", volume:"", notes:"", produit:"", dosage:"", numeroLot:"", entonnageMarcId:"", entonnageCuveId:"", entonnageCuves:[{cuveId:"",volume:"",vendangeId:""}], entonnageVendangeId:"", entonnageFuts:[{futId:"",volume:""}], assemblageVolumes:{}, perteVolumes:{}, ouillageDestFuts:[{futId:"",volume:""}], mutageCuveId:"", mutageBourbesHL:"", mutageAlcoolHL:"", mutageDegreAlcool:"", mutageDestId:"", distillerieSources:[{id:"",volume:""}],
  });
  // Dégustation form - une ligne par dégustateur
  const [degForm, setDegForm] = useState({
    futId:"", session:"", date:new Date().toISOString().slice(0,10),
    lignes: degustateurs.filter(d=>d.actif).map(d=>({ degustateur:d.nom, boise:"", longueur:"", noteG:"", commentaire:"" })),
  });

  useEffect(()=>{
    window.addEventListener('error', (e) => setAppError(e.message + ' at ' + e.filename + ':' + e.lineno));
    window.addEventListener('unhandledrejection', (e) => setAppError(String(e.reason)));
  }, []);
  // Toutes les donnees sont dans Firebase - pas de localStorage

  // Garder la page (vue) courante dans l'URL pour qu'un rafraichissement
  // (F5) reste sur la meme page au lieu de revenir a l'accueil.
  useEffect(()=>{
    try {
      const params = new URLSearchParams(window.location.search);
      params.set("view", view);
      if(view==="tonneaux") params.set("tab", tonneauxTab); else params.delete("tab");
      if(view==="fiche" && selectedFut) params.set("fut", selectedFut); else params.delete("fut");
      const newUrl = window.location.pathname + "?" + params.toString();
      window.history.replaceState(null, "", newUrl);
    } catch(e) {}
  }, [view, tonneauxTab, selectedFut]);

  // Si on recharge sur la fiche d'un fut qui n'existe plus, revenir a la liste
  // (on attend que les vraies donnees Firebase soient chargees avant de verifier,
  // pour ne pas se baser sur les donnees de demarrage).
  useEffect(()=>{
    if(firebaseLoaded && view==="fiche" && selectedFut && !tonneaux.find(t=>t.id===selectedFut)) {
      setView("tonneaux"); setSelectedFut(null);
    }
  }, [firebaseLoaded, view, selectedFut, tonneaux]);

  // Firebase save helpers
  const saveTonneau = (t) => fbSave("tonneaux", t.id, t);
  const saveApportParcelle = (a) => fbSave("apportsParcelles", a.id, a);
  const deleteApportParcelle = (id) => fbDelete("apportsParcelles", id);
  const deleteTonneauFb = (id) => fbDelete("tonneaux", id);
  const saveMouvement = (m) => fbSave("mouvements", m.id, m);
  const deleteMouvementFb = (id) => fbDelete("mouvements", id);
  const saveDegustation = (d) => fbSave("degustations", d.id, d);
  const deleteDegustationFb = (id) => fbDelete("degustations", id);
  const saveAnalyse = (a) => fbSave("analyses", a.id, a);
  const deleteAnalyseFb = (id) => fbDelete("analyses", id);
  const saveCampagne = (c) => fbSave("campagnes", c.id, c);
  const deleteCampagneFb = (id) => fbDelete("campagnes", id);
  const saveTirage = (t) => fbSave("tirages", t.id, t);
  const saveAssemblage = (a) => fbSave("assemblages", a.id, a);
  const deleteAssemblageFb = (id) => fbDelete("assemblages", id);
  const deleteTirageFb = (id) => fbDelete("tirages", id);
  const saveVendange = (v) => fbSave("vendanges", v.id, v);
  const deleteVendangeFb = (id) => fbDelete("vendanges", id);

  // Edition directe d'un lot de stock bouteilles (corrige une erreur de saisie,
  // y compris sur un lot cree par une division vers un statut d'habillage).
  const openEditLot = (lot) => {
    setEditingLot(lot);
    setLotEditForm({
      cuvee: lot.cuvee||"",
      millesime: lot.millesime||"",
      lot: lot.lot||"",
      format: lot.format||"75cl",
      dateTirage: lot.dateTirage||"",
      statut: lot.statut||STATUTS_BOUTEILLES[0],
      lieu: lot.lieu||"Domaine",
      qteActuelle: lot.qteActuelle??"",
      notes: lot.notes||"",
    });
  };
  const saveEditLot = () => {
    if(!lotEditForm.cuvee) return alert("La cuvée est requise.");
    const qte = parseInt(lotEditForm.qteActuelle);
    if(isNaN(qte)||qte<0) return alert("Quantité invalide.");
    const delta = qte - (editingLot.qteActuelle||0);
    const updated = {...editingLot, ...lotEditForm, qteActuelle:qte};
    // Deduire coiffes si le statut passe a Habille CRD/Export alors qu'il ne l'etait pas avant
    // (meme logique que Mouvement et Diviser, pour rester coherent)
    const devientHabille = (updated.statut==="Habille CRD"||updated.statut==="Habille Export") && editingLot.statut!==updated.statut;
    if(devientHabille) {
      const lotFmt = updated.format;
      const typeCoiffe = updated.statut==="Habille CRD"
        ? "CRD"+(lotFmt==="Magnum"?" Magnum":lotFmt==="Jeroboam"?" Jeroboam":"")
        : "Export"+(lotFmt==="Jeroboam"?" Jeroboam":"");
      const deduction = {id:"coiffe_"+Date.now(),type:typeCoiffe,operation:"utilisation",qte:String(qte),date:new Date().toISOString().slice(0,10),notes:"Modification - Habillage "+updated.cuvee,timestamp:new Date().toISOString()};
      setCoiffesStock(prev=>[deduction,...prev]);
      fbSave("coiffes",deduction.id,deduction);
    }
    // Si ce lot est issu d'une division, ajuster le lot lie en sens inverse pour garder le total constant
    if(delta!==0 && editingLot.linkedLotId) {
      const linked = stockBouteilles.find(x=>x.id===editingLot.linkedLotId);
      if(linked) {
        const newLinkedQte = (linked.qteActuelle||0) - delta;
        if(newLinkedQte<0) return alert(`Impossible : le lot lié "${linked.cuvee} ${linked.format} (${linked.statut})" ne contient que ${linked.qteActuelle} bouteille(s), pas assez pour compenser cet ajustement.`);
        const updatedLinked = {...linked, qteActuelle:newLinkedQte};
        setStockBouteilles(prev=>prev.map(x=>{
          if(x.id===editingLot.id) return updated;
          if(x.id===linked.id) return updatedLinked;
          return x;
        }));
        fbSave("stockBouteilles", updatedLinked.id, updatedLinked);
        fbSave("stockBouteilles", updated.id, updated);
        setEditingLot(null); setLotEditForm(null);
        return;
      }
    }
    setStockBouteilles(prev=>prev.map(x=>x.id===editingLot.id?updated:x));
    fbSave("stockBouteilles", updated.id, updated);
    setEditingLot(null); setLotEditForm(null);
  };
  const saveParcelle = (p) => fbSave("parcelles", p.id, p);
  const deleteParcelleFb = (id) => fbDelete("parcelles", id);

  // Annuler une division de lot : refusionne avec le lot lie et restitue les coiffes deduites
  const annulerDivision = (lot) => {
    const linked = stockBouteilles.find(x=>x.id===lot.linkedLotId);
    if(!linked) return alert("Le lot lié est introuvable (a peut-être déjà été modifié depuis).");
    if(!window.confirm(`Annuler cette division ? Les ${lot.qteActuelle} bouteille(s) seront refusionnées avec le lot "${linked.cuvee} ${linked.format} (${linked.statut})", et les coiffes éventuellement déduites seront restituées.`)) return;
    // Restituer les coiffes si cette division en avait deduit
    if(lot.divisionCoiffeId) {
      setCoiffesStock(prev=>prev.filter(c=>c.id!==lot.divisionCoiffeId));
      fbDelete("coiffes", lot.divisionCoiffeId);
    }
    const updatedLinked = {...linked, qteActuelle:(linked.qteActuelle||0)+(lot.qteActuelle||0), linkedLotId:null};
    setStockBouteilles(prev=>prev.filter(x=>x.id!==lot.id).map(x=>x.id===linked.id?updatedLinked:x));
    fbSave("stockBouteilles", updatedLinked.id, updatedLinked);
    fbDelete("stockBouteilles", lot.id);
  };

  // Refresh depuis Firebase
  // -- STOCK HELPERS ----------------------------------------------------
  // Calcule les lots de bouteilles depuis les tirages
  const getLots = () => {
    const lots = [];
    tirages.forEach(t => {
      const moisDepuisTirage = t.date ? Math.floor((new Date()-new Date(t.date))/(1000*60*60*24*30.5)) : 0;
      const commercialisable = moisDepuisTirage >= 15;
      [["75", t.qte75, t.lot75, "Bouteille 75cl"],
       ["magnum", t.qteMagnum, t.lotMagnum, "Magnum 1.5L"],
       ["jeroboam", t.qteJeroboam, t.lotJeroboam, "Jeroboam 3L"]
      ].forEach(([fmt, qte, lot, label]) => {
        if((parseInt(qte)||0) > 0) {
          // Trouver le dernier mouvement de ce lot
          const mouvLot = degorgements.filter(d=>d.lotId===lot).sort((a,b)=>new Date(b.date)-new Date(a.date));
          const dernierMvt = mouvLot[0];
          // Calculer les pertes
          const pertesTotales = mouvLot.reduce((s,d)=>s+(parseInt(d.pertes)||0),0);
          // Deduire les clotures
          const vendu = clotures.reduce((s,c)=>{
            return s + (c.lignes||[]).filter(l=>l.lot===lot).reduce((ss,l)=>ss+(parseInt(l.qte)||0),0);
          }, 0);
          const qteActuelle = Math.max(0, (parseInt(qte)||0) - pertesTotales - vendu);
          lots.push({
            id: `${t.id}_${fmt}`,
            lot: lot||"",
            tirageId: t.id,
            cuvee: t.cuvee,
            millesime: t.millesime,
            format: fmt,
            formatLabel: label,
            dateTirage: t.date,
            moisDepuisTirage,
            commercialisable,
            statut: dernierMvt?.statut || "Sur latte / Sur pointe",
            lieu: dernierMvt?.lieuArrivee || "Domaine",
            qteInitiale: parseInt(qte)||0,
            pertesTotales,
            vendu,
            qteActuelle,
          });
        }
      });
    });
    return lots.filter(l=>l.qteActuelle>0);
  };

  const getStockActuel = () => getLots();

  // Traitement
  // Upload PDF en base64 dans Firestore
  // meta : { typeDoc: "calendrier"|"facture"|"certificat_bio", fournisseur, dateValidite }
  const uploadPdf = (file, campagne, nom, categorie="traitements", meta={}) => {
    if(!file) return;
    if(file.size > 730000) { alert("Le PDF est trop volumineux (max ~700 Ko). Compressez-le d'abord."); return; }
    setUploadingPdf(true);
    const reader = new FileReader();
    reader.onload = (e) => {
      const base64 = e.target.result;
      const pdfDoc = { id:`pdf_${Date.now()}`, campagne:String(campagne), nom:nom||file.name, base64, dateUpload:new Date().toISOString(), categorie,
        typeDoc: meta.typeDoc||"calendrier", fournisseur: (meta.fournisseur||"").trim(), dateValidite: meta.dateValidite||"",
        ...(meta.dateFacture!==undefined?{dateFacture:meta.dateFacture}:{}), ...(meta.produits!==undefined?{produits:meta.produits}:{}) };
      // Firestore refuse les documents de plus de 1 Mo : le PDF encodé en base64 pèse ~1,37x le fichier.
      if(base64.length > 1000000) {
        setUploadingPdf(false);
        alert(`Ce PDF est trop lourd pour être enregistré (${Math.round(file.size/1024)} Ko). La limite réelle est d'environ 700 Ko : compressez-le (ex : ilovepdf.com > Compresser PDF) puis réessayez.`);
        return;
      }
      setPdfDocs(prev=>[...prev, pdfDoc]);
      fbSave("pdfDocs", pdfDoc.id, pdfDoc)
        .then(()=>setUploadingPdf(false))
        .catch(err=>{
          setUploadingPdf(false);
          setPdfDocs(prev=>prev.filter(p=>p.id!==pdfDoc.id));
          alert("Le document n'a pas pu être enregistré : "+(err?.message||err));
        });
    };
    reader.readAsDataURL(file);
  };

  const deletePdf = (pdf) => {
    if(!window.confirm("Supprimer ce document ?")) return;
    setPdfDocs(prev=>prev.filter(p=>p.id!==pdf.id));
    fbDelete("pdfDocs", pdf.id);
  };

  const openPdf = (pdf) => {
    const w = window.open();
    w.document.write(`<iframe src="${pdf.base64}" style="width:100%;height:100vh;border:none;"/>`);
  };

  // Calcul g de cuivre = dose (kg ou L) * teneur (g/kg ou g/L) * surface
  const calculCuivre = (dose, teneur, surface, unite) => {
    const d = parseFloat(dose)||0;
    const t = parseFloat(teneur)||0;
    const s = parseFloat(surface)||0;
    if(!d || !t || !s) return null;
    // dose en kg/ha ou L/ha * teneur g/kg ou g/L = g/ha * surface ha = g total
    return Math.round(d * t * s);
  };

  // Submit stock produit
  // Upload facture PDF
  const uploadFacture = (file, nom) => {
    if(!file) return;
    if(file.size > 730000) { alert("Le PDF est trop volumineux (max ~700 Ko). Compressez-le d'abord."); return; }
    setUploadingPdf(true);
    const reader = new FileReader();
    reader.onload = (e) => {
      const base64 = e.target.result;
      const doc = { id:`facture_${Date.now()}`, nom:nom||file.name, base64, dateUpload:new Date().toISOString() };
      if(base64.length > 1000000) {
        setUploadingPdf(false);
        alert(`Ce PDF est trop lourd pour être enregistré (${Math.round(file.size/1024)} Ko). La limite réelle est d'environ 700 Ko : compressez-le puis réessayez.`);
        return;
      }
      setPdfFactures(prev=>[...prev, doc]);
      fbSave("pdfFactures", doc.id, doc)
        .then(()=>setUploadingPdf(false))
        .catch(err=>{
          setUploadingPdf(false);
          setPdfFactures(prev=>prev.filter(p=>p.id!==doc.id));
          alert("La facture n'a pas pu être enregistrée : "+(err?.message||err));
        });
    };
    reader.readAsDataURL(file);
  };

  const deleteFacture = (id) => {
    if(!window.confirm("Supprimer ce document ?")) return;
    setPdfFactures(prev=>prev.filter(p=>p.id!==id));
    fbDelete("pdfFactures", id);
  };

  const openPdfFacture = (pdf) => {
    const w = window.open();
    w.document.write(`<iframe src="${pdf.base64}" style="width:100%;height:100vh;border:none;"/>`);
  };

  // ===== Justificatifs =====
  // Liste unique de tous les documents, classés par domaine / catégorie / type
  const justifs = [
    ...pdfDocs.map(p=>({...p, _src:"pdfDocs"})),
    ...pdfFactures.map(f=>({...f, categorie:"stock_produits", typeDoc:"facture", campagne:String(f.campagne||(f.dateUpload||"").slice(0,4)), _src:"pdfFactures"})),
  ].map(p=>{
    const cat = p.categorie || "traitements";
    const info = JUSTIF_CATS.find(c=>c.cat===cat) || {cat, dom:"autre", lbl:cat};
    const type = info.dom==="officiel" ? "officiel" : cat==="analyses_labo" ? "bulletin_analyse"
      : (p.typeDoc && JUSTIF_TYPES[p.typeDoc]) ? p.typeDoc : (["traitements","biodynamie","amendements"].includes(cat) ? "calendrier" : "facture");
    const date = String(p.dateFacture || p.dateUpload || "").slice(0,10);
    return {...p, _cat:cat, _dom:info.dom, _catLbl:info.lbl, _type:type, _date:date, _camp:String(p.campagne || date.slice(0,4) || "")};
  });
  const etatCertifJustif = (p) => {
    if(!p || (p.typeDoc!=="certificat_bio" && p._type!=="certificat_bio") || !p.dateValidite) return null;
    const jours = Math.round((new Date(p.dateValidite) - new Date(new Date().toISOString().slice(0,10))) / 86400000);
    if(jours < 0)   return {k:"expire",  txt:`Expiré depuis le ${fmt(p.dateValidite)}`, c:"#b03a2e", bg:"#fbe9e7"};
    if(jours <= 60) return {k:"bientot", txt:`Expire le ${fmt(p.dateValidite)} (${jours} j)`, c:"#a0520a", bg:"#fbe6d0"};
    return {k:"valide", txt:`Valide jusqu'au ${fmt(p.dateValidite)}`, c:"#1a7a40", bg:"#e2f2e6"};
  };
  // Produits utilisés pendant une campagne (vigne : campagne saisie ; vinification : campagne de vendange de la date)
  const produitsUtilisesCampagne = (Y) => {
    const nrm = (x) => String(x||"").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/\s+/g," ").trim();
    const map = {};
    const add = (nom, usage) => { const n=String(nom||"").trim(); if(!n) return; const k=nrm(n); (map[k] ||= {cle:k, nom:n, usages:new Set()}).usages.add(usage); };
    traitements.filter(t=>String(t.campagne)===Y).forEach(t=>(t.produits||[]).forEach(p=>add(p.nom,"Traitements")));
    biodynamies.filter(b=>String(b.campagne)===Y).forEach(b=>add(b.produit,"Biodynamie"));
    amendements.filter(a=>String(a.campagne)===Y).forEach(a=>add(a.produit,"Amendements"));
    vendanges.filter(v=>String(v.date||"").slice(0,4)===Y).forEach(v=>(v.produitsAjoutes||[]).forEach(p=>add(p.nom,"Vendanges")));
    mouvements.filter(m=>m.produit && String(campagneAnneeDe(m.date))===Y).forEach(m=>add(m.produit,"Mouvements"));
    tirages.filter(t=>String(campagneAnneeDe(t.date))===Y).forEach(t=>(t.produitsOeno||[]).forEach(p=>add(p.nom,"Tirage")));
    return Object.values(map).map(x=>({...x, usages:[...x.usages]})).sort((a,b)=>a.nom.localeCompare(b.nom,"fr"));
  };
  const telechargerZipJustifs = async (liste) => {
    setJustZip(true);
    try {
      const JSZip = (await import("jszip")).default; const z = new JSZip(); const vus = new Set();
      const san = (x) => String(x||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-zA-Z0-9._ -]+/g,"_").replace(/\s+/g," ").trim().slice(0,80) || "document";
      liste.forEach(p=>{
        const b64 = String(p.base64||"").split(",").pop(); if(!b64) return;
        const dossier = `${san(JUSTIF_DOMAINES[p._dom]?.lbl)}/${san(p._catLbl)}`;
        const base = san([p._date, JUSTIF_TYPES[p._type]?.lbl, p.fournisseur, p.nom].filter(Boolean).join(" - "));
        let nom = `${dossier}/${base}.pdf`, i = 2;
        while(vus.has(nom)) nom = `${dossier}/${base} (${i++}).pdf`;
        vus.add(nom); z.file(nom, b64, {base64:true});
      });
      const blob = await z.generateAsync({type:"blob"});
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a"); a.href = url; a.download = `Justificatifs_${new Date().toISOString().slice(0,10)}.zip`;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(url), 5000);
    } catch(err){ console.error(err); alert("Le ZIP n'a pas pu être créé : "+(err?.message||err)); }
    setJustZip(false);
  };
  // Modifier le classement d'un document (une facture de l'ancien stock produits passe dans pdfDocs)
  const enregistrerModifJustif = (f) => {
    const base = f._src==="pdfFactures" ? pdfFactures.find(x=>x.id===f.id) : pdfDocs.find(x=>x.id===f.id);
    if(!base) return alert("Document introuvable.");
    const maj = {...base, nom:(f.nom||"").trim()||base.nom, categorie:f.categorie, typeDoc:f.typeDoc, campagne:String(f.campagne||""),
      fournisseur:(f.fournisseur||"").trim(), produits:(f.produits||"").trim(),
      dateFacture: f.typeDoc==="facture" ? (f.dateFacture||"") : (base.dateFacture||""),
      dateValidite: f.typeDoc==="certificat_bio" ? (f.dateValidite||"") : ""};
    setPdfDocs(prev=>[...prev.filter(x=>x.id!==maj.id), maj]);
    if(f._src==="pdfFactures") setPdfFactures(prev=>prev.filter(x=>x.id!==f.id));
    fbSave("pdfDocs", maj.id, maj)
      .then(()=>{ if(f._src==="pdfFactures") fbDelete("pdfFactures", f.id); })
      .catch(err=>alert("La modification n'a pas pu être enregistrée : "+(err?.message||err)));
  };
  // ---- Facture → entrées en stock ----
  const preparerEntreeStock = async (doc) => {
    setStockFact({doc, lignes:[], chargement:true});
    try {
      const bin = atob(String(doc.base64||"").split(",").pop()); const u = new Uint8Array(bin.length);
      for(let i=0;i<bin.length;i++) u[i] = bin.charCodeAt(i);
      const pages = await lirePdfTextePositionne(new Blob([u], {type:"application/pdf"}));
      const lignes = lignesTextePdf(pages);
      const trouv = analyserFactureStock(lignes, stockProduits, facteurUnite);
      setStockFact({doc, chargement:false, nbLignesTexte:lignes.length,
        lignes: trouv.map((t,i)=>({key:"l"+i, texte:t.texte, produitId:t.produitId, quantite:t.quantite!=null?String(t.quantite):"", detail:t.detail, inclure:t.quantite!=null}))});
    } catch(err){
      console.error(err);
      setStockFact({doc, chargement:false, nbLignesTexte:0, erreur:(err?.message||String(err)), lignes:[]});
    }
  };
  const validerEntreeStock = () => {
    const st = stockFact; if(!st) return;
    const qn = (v) => parseFloat(String(v||"").replace(",","."));
    const sel = st.lignes.filter(l=>l.inclure && l.produitId && qn(l.quantite)>0);
    if(!sel.length) return alert("Cochez au moins une ligne avec un produit et une quantité.");
    const auj = new Date().toISOString().slice(0,10);
    const entrees = sel.map(l=>{ const sp=stockProduits.find(x=>x.id===l.produitId); return {produitId:l.produitId, nom:sp?.nom||"", quantite:Math.round(qn(l.quantite)*1000)/1000, unite:sp?.unite||"", ligne:l.texte||"", date:auj}; });
    const parProd = {}; entrees.forEach(e=>{ parProd[e.produitId]=(parProd[e.produitId]||0)+e.quantite; });
    setStockProduits(prev=>prev.map(sp=>{ if(!(sp.id in parProd)) return sp;
      const maj = {...sp, stockActuel:String(Math.round(((parseFloat(sp.stockActuel)||0)+parProd[sp.id])*100)/100)}; fbSave("stockProduits", sp.id, maj); return maj; }));
    const col = st.doc._src==="pdfFactures" ? "pdfFactures" : "pdfDocs";
    const base = (col==="pdfFactures" ? pdfFactures : pdfDocs).find(x=>x.id===st.doc.id);
    if(base){
      const maj = {...base, entreesStock:[...(base.entreesStock||[]), ...entrees], produits: base.produits || [...new Set(entrees.map(e=>e.nom))].join(", ")};
      if(col==="pdfFactures") setPdfFactures(prev=>prev.map(x=>x.id===maj.id?maj:x)); else setPdfDocs(prev=>prev.map(x=>x.id===maj.id?maj:x));
      fbSave(col, maj.id, maj);
    }
    setStockFact(null);
  };
  // Suppression d'un justificatif : propose de retirer du stock ce que la facture y avait ajouté
  const supprimerJustif = (p) => {
    if(!window.confirm(`Supprimer « ${p.nom} » ?`)) return;
    if((p.entreesStock||[]).length && window.confirm(`Cette facture avait ajouté au stock : ${p.entreesStock.map(e=>`${e.quantite} ${e.unite} ${e.nom}`).join(", ")}.\nRetirer ces quantités du stock ?`))
      p.entreesStock.forEach(e=>updateStockProduit(e.produitId, -e.quantite));
    if(p._src==="pdfFactures"){ setPdfFactures(prev=>prev.filter(x=>x.id!==p.id)); fbDelete("pdfFactures", p.id); }
    else { setPdfDocs(prev=>prev.filter(x=>x.id!==p.id)); fbDelete("pdfDocs", p.id); }
  };
  const ouvrirJustificatifs = ({cats=[], campagne=""}={}) => {
    const c0 = JUSTIF_CATS.find(c=>c.cat===cats[0]);
    setJustDom(c0?c0.dom:""); setJustCat(cats.length===1?cats[0]:""); setJustType(""); setJustFourn(""); setJustRecherche("");
    setJustCamp(campagne?String(campagne):""); setView(c0 ? `justif_${c0.dom}` : "justif_vigne"); window.scrollTo(0,0);
  };
  // Encart des onglets métier : les documents sont gérés dans l'onglet Justificatifs
  const LienJustificatifs = ({cats, campagne, titre}) => {
    const n = justifs.filter(p=>cats.includes(p._cat) && (!campagne || p._camp===String(campagne))).length;
    return (
      <div style={{...s.card,marginTop:"14px",display:"flex",alignItems:"center",gap:"12px",flexWrap:"wrap",borderLeft:"3px solid #b8860b"}}>
        <span style={{fontSize:"20px"}}>📎</span>
        <div style={{flex:"1 1 260px"}}>
          <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>{titre}</div>
          <div style={{fontSize:"11px",color:"#9a8870"}}>{n} document(s){campagne?` pour ${campagne}`:""} · tous les justificatifs sont regroupés dans l'onglet Justificatifs</div>
        </div>
        <button type="button" style={s.ghost} onClick={()=>ouvrirJustificatifs({cats, campagne})}>Ouvrir les justificatifs →</button>
      </div>
    );
  };

  const submitStockProduit = () => {
    if(!produitForm.nom.trim()) return alert("Le nom du produit est requis.");
    const p = {
      id: editingStockProd ? editingStockProd.id : `prod_${Date.now()}`,
      ...produitForm,
      substanceActive: produitForm.substanceActive || produitForm.matiereActive || "Cuivre",
      stockActuel: editingStockProd ? (produitForm.stockActuel!==undefined ? produitForm.stockActuel : editingStockProd.stockActuel) : (produitForm.stockInitial||"0"),
      timestamp: new Date().toISOString()
    };
    if(editingStockProd){
      setStockProduits(prev=>prev.map(x=>x.id===p.id?p:x));
    } else {
      setStockProduits(prev=>[p,...prev]);
    }
    fbSave("stockProduits", p.id, p);
    setProduitForm(PRODUIT_EMPTY); setEditingStockProd(null); setShowStockProdForm(false);
  };

  const addFromCatalogue = (cat) => {
    const p = {
      id:`prod_${Date.now()}`,
      nom:cat.nom, nAmm:cat.nAmm||"",
      substanceActive:cat.substanceActive||cat.matiereActive||"Autre",
      teneurCuivre:String(cat.teneurCuivre||0),
      unite:cat.unite||"kg",
      stockActuel:"0",
      fournisseur:cat.fournisseur||"",
      observations:"",
      timestamp:new Date().toISOString()
    };
    setStockProduits(prev=>[p,...prev]);
    fbSave("stockProduits", p.id, p);
  };

  const updateStockProduit = (id, delta) => {
    setStockProduits(prev=>prev.map(p=>{
      if(p.id!==id) return p;
      const newStock = Math.round(((parseFloat(p.stockActuel)||0) + delta)*100)/100;
      const updated = {...p, stockActuel:String(newStock)};
      fbSave("stockProduits", id, updated);
      return updated;
    }));
  };

  // Import BL via Claude API
  const importerBL = async (file) => {
    if(!file) return;
    setImportBLLoading(true);
    setImportBLResult([]);
    try {
      const base64 = await new Promise((res,rej)=>{ const r=new FileReader(); r.onload=e=>res(e.target.result.split(",")[1]); r.onerror=rej; r.readAsDataURL(file); });
      const resp = await fetch("https://api.anthropic.com/v1/messages",{
        method:"POST",
        headers:{"Content-Type":"application/json"},
        body:JSON.stringify({
          model:"claude-sonnet-4-20250514",
          max_tokens:1000,
          messages:[{role:"user",content:[
            {type:"document",source:{type:"base64",media_type:"application/pdf",data:base64}},
            {type:"text",text:"Extrait les produits phytosanitaires de ce BL/conseil. Reponds UNIQUEMENT en JSON valide, sans backticks ni texte. Format: [{nom,nAmm,substanceActive,teneurCuivre,unite,fournisseur}] - teneurCuivre=g de cuivre/kg ou /L (0 si pas de cuivre)."}
          ]}]
        })
      });
      const data = await resp.json();
      const text = data.content?.map(c=>c.text||"").join("");
      const produits = JSON.parse(text.replace(/```json|```/g,"").trim());
      setImportBLResult(produits);
    } catch(e) { alert("Erreur import: "+e.message); }
    setImportBLLoading(false);
  };

  const confirmerImportBL = () => {
    importBLResult.forEach(cat => {
      const existe = stockProduits.find(p=>p.nAmm===cat.nAmm||p.nom.toLowerCase()===cat.nom.toLowerCase());
      if(!existe) addFromCatalogue(cat);
    });
    setImportBLResult([]); setShowImportBL(false);
  };

  const isCampagneClosed = (campagne) => campagnesClosees.includes(String(campagne));

  const cloturerCampagne = (campagne) => {
    if(!window.confirm(`Cloture la campagne ${campagne} ? Les traitements ne pourront plus etre modifies.`)) return;
    const newList = [...new Set([...campagnesClosees, String(campagne)])];
    setCampagnesClosees(newList);
    // Sauvegarder la surface en production au moment de la cloture
    const surfSnapshot = parcelles.filter(p=>statutParcelle(p)==="production").reduce((s,p)=>s+(parseFloat(p.surface)||0),0);
    const rendExistant = rendementsAnnuels.find(r=>r.annee===String(campagne));
    if(rendExistant) {
      const updated = {...rendExistant, surfaceSnapshot:surfSnapshot};
      setRendementsAnnuels(prev=>prev.map(r=>r.annee===String(campagne)?updated:r));
      fbSave("rendements", updated.id, updated);
    } else {
      const r = {id:"rend_"+campagne, annee:String(campagne), surfaceSnapshot:surfSnapshot, timestamp:new Date().toISOString()};
      setRendementsAnnuels(prev=>[r,...prev]);
      fbSave("rendements", r.id, r);
    }
    // Sauvegarder la reserve RI au moment de la cloture
    if(rendExistant||true) {
      const rend = rendementsAnnuels.find(r=>r.annee===String(campagne));
      if(rend) {
        const updated = {...rend, reserveRISnapshot:parseFloat(reserveRI.volumeKg)||0};
        setRendementsAnnuels(prev=>prev.map(r=>r.annee===String(campagne)?updated:r));
        fbSave("rendements", updated.id, updated);
      }
    }
    fbSave("campagnesClosees", String(campagne), {campagne: String(campagne), closedAt: new Date().toISOString()});
  };

  const rouvrirCampagne = (campagne) => {
    if(!window.confirm(`Rouvrir la campagne ${campagne} ?`)) return;
    setCampagnesClosees(prev=>prev.filter(c=>c!==String(campagne)));
    fbDelete("campagnesClosees", String(campagne));
  };

  const submitBiody = () => {
    if(!biodyForm.date) return alert("La date est requise.");
    const b = { id:editingBiody?editingBiody.id:`biody_${Date.now()}`, ...biodyForm, timestamp:new Date().toISOString() };
    if(editingBiody){
      setBiodynamies(prev=>prev.map(x=>x.id===b.id?b:x));
      if(biodyForm.produit && biodyForm.surface && biodyForm.dose) {
        deduireStock([{nom:biodyForm.produit,dose:biodyForm.dose,unite:biodyForm.unite||"g"}], biodyForm.surface,
          editingBiody.produit&&editingBiody.dose?[{nom:editingBiody.produit,dose:editingBiody.dose,unite:editingBiody.unite||"g"}]:[], editingBiody.surface);
      }
    } else {
      setBiodynamies(prev=>[b,...prev]);
      if(biodyForm.produit && biodyForm.surface && biodyForm.dose) {
        deduireStock([{nom:biodyForm.produit, dose:biodyForm.dose, unite:biodyForm.unite||"g"}], biodyForm.surface);
      }
    }
    fbSave("biodynamies", b.id, b);
    setBiodyForm({campagne:new Date().getFullYear().toString(),date:"",surface:"",produit:"",dose:"",unite:"g",observations:""});
    setEditingBiody(null); setShowBiodyForm(false);
  };

  const submitAmend = () => {
    if(!amendForm.produit) return alert("Le produit est requis.");
    const a = { id:editingAmend?editingAmend.id:`amend_${Date.now()}`, ...amendForm, timestamp:new Date().toISOString() };
    if(editingAmend){ setAmendements(prev=>prev.map(x=>x.id===a.id?a:x)); }
    else {
      setAmendements(prev=>[a,...prev]);
      // Deduire la quantite d'amendement du stock
      if(amendForm.produit && amendForm.quantite) {
        const stockProd = stockProduits.find(sp=>
          sp.nom.toLowerCase().includes(amendForm.produit.toLowerCase().slice(0,5)) ||
          amendForm.produit.toLowerCase().includes(sp.nom.toLowerCase().slice(0,5))
        );
        if(stockProd) {
          const qte = parseFloat(amendForm.quantite.replace(/[^0-9.]/g,""))||0;
          const newStock = Math.max(0, (parseFloat(stockProd.stockActuel)||0) - qte);
          const updated = {...stockProd, stockActuel: String(Math.round(newStock*100)/100)};
          setStockProduits(prev=>prev.map(sp=>sp.id===stockProd.id?updated:sp));
          fbSave("stockProduits", stockProd.id, updated);
        }
      }
    }
    fbSave("amendements", a.id, a);
    setAmendForm({campagne:new Date().getFullYear().toString(),parcelle:"",date:"",surface:"",produit:"",quantite:"",nTotal:"",nParHa:"",observations:"",teneurAzote:""});
    setEditingAmend(null); setShowAmendForm(false);
  };

  const findStockProd = (nom) => stockProduits.find(sp =>
    sp.nom.toLowerCase().includes((nom||"").toLowerCase().slice(0,6)) ||
    (nom||"").toLowerCase().includes(sp.nom.toLowerCase().slice(0,6))
  );

  // Facteur de conversion entre l'unité de dose et l'unité du stock (ex. dose en g, stock en kg -> x0,001)
  const facteurUnite = (de, vers) => {
    const n = (u)=>String(u||"").trim().toLowerCase().replace("ml","ml");
    const a=n(de), b=n(vers);
    if(!a||!b||a===b) return 1;
    const t={"g>kg":0.001,"kg>g":1000,"ml>l":0.001,"l>ml":1000};
    return t[a+">"+b] ?? 1;
  };
  const deduireStock = (produits, surface, produitsAnciensOpt, surfaceAncienneOpt) => {
    const surf = parseFloat(surface)||0;
    const surfAnc = parseFloat(surfaceAncienneOpt)||0;
    // Groupe par produit pour faire le calcul net
    const updates = {};
    // Rembourser les anciennes doses si modification
    if(produitsAnciensOpt) {
      produitsAnciensOpt.forEach(p => {
        if(!p.nom) return;
        const sp = findStockProd(p.nom);
        if(!sp) return;
        const dose = (parseFloat(p.dose)||0) * facteurUnite(p.unite, sp.unite);
        const qte = dose * surfAnc;
        if(!updates[sp.id]) updates[sp.id] = {sp, delta:0};
        updates[sp.id].delta += qte; // rembourse
      });
    }
    // Deduire les nouvelles doses
    produits.forEach(p => {
      if(!p.nom) return;
      const sp = findStockProd(p.nom);
      if(!sp || surf <= 0) return;
      const dose = (parseFloat(p.dose)||0) * facteurUnite(p.unite, sp.unite);
      const qte = dose * surf;
      if(!updates[sp.id]) updates[sp.id] = {sp, delta:0};
      updates[sp.id].delta -= qte; // deduit
    });
    // Appliquer tous les updates
    Object.values(updates).forEach(({sp, delta}) => {
      const newStock = Math.round(((parseFloat(sp.stockActuel)||0) + delta)*100)/100;
      const updated = {...sp, stockActuel: String(newStock)};
      setStockProduits(prev=>prev.map(x=>x.id===sp.id?updated:x));
      fbSave("stockProduits", sp.id, updated);
    });
  };

  const submitTraitement = () => {
    if(!traitForm.date) return alert("La date est requise.");
    if(!traitForm.campagne) return alert("La campagne est requise.");
    const cuAuto = traitForm.produits.reduce((s,p)=>s+(parseFloat(p.cuivre)||0),0);
    const cuivreTotal = traitForm.cuivreTotal || (cuAuto>0?String(cuAuto):"");
    const t = { id:editingTrait?editingTrait.id:`trait_${Date.now()}`, ...traitForm, cuivreTotal, timestamp:new Date().toISOString() };
    if(editingTrait){
      setTraitements(prev=>prev.map(x=>x.id===t.id?t:x));
      // Rembourser ancienne dose + deduire nouvelle
      if(traitForm.produits.length>0 && traitForm.surface) {
        deduireStock(traitForm.produits, traitForm.surface, editingTrait.produits, editingTrait.surface);
      }
    } else {
      setTraitements(prev=>[t,...prev]);
      if(traitForm.produits.length>0 && traitForm.surface) {
        deduireStock(traitForm.produits, traitForm.surface);
      }
    }
    fbSave("traitements", t.id, t);
    setTraitForm(TRAIT_EMPTY); setEditingTrait(null); setShowTraitForm(false);
  };

  const addTraitProduit = () => {
    if(!traitProduit.nom.trim()) return;
    setTraitForm(f=>({...f, produits:[...f.produits, {...traitProduit, id:`p_${Date.now()}`}]}));
    setTraitProduit({nom:"", dose:"", matiereActive:"", cuivre:""}); setShowTraitProduit(false);
  };

  const submitDegorgement = () => {
    if(!degorgeForm.lotId) return alert("Selectionnez un lot.");
    const lotObj = getLots().find(l=>l.id===degorgeForm.lotId);
    if(!degorgeForm.date) return alert("La date est requise.");
    if(!degorgeForm.operateur) return alert("L'operateur est requis.");
    const d = { id:editingDegorge?editingDegorge.id:`deg_${Date.now()}`, ...degorgeForm, timestamp:new Date().toISOString() };
    if(editingDegorge){ setDegorgements(prev=>prev.map(x=>x.id===d.id?d:x)); }
    else { setDegorgements(prev=>[d,...prev]); }
    fbSave("degorgements", d.id, d);
    setDegorgeForm(DEGORGE_EMPTY); setEditingDegorge(null); setShowDegorgeForm(false);
  };

  const submitCloture = () => {
    if(!clotureForm.date) return alert("Le mois est requis.");
    if(!clotureForm.operateur) return alert("L'operateur est requis.");
    if(clotureForm.lignes.length===0) return alert("Ajoutez au moins une ligne.");
    const c = { id:`cloture_${Date.now()}`, ...clotureForm, timestamp:new Date().toISOString() };
    setClotures(prev=>[c,...prev]);
    fbSave("clotures", c.id, c);
    setClotureForm(CLOTURE_EMPTY); setShowCloture(false);
  };

  const importCsvCloture = () => {
    const lines = clotureForm.importCsv.trim().split("\n").filter(l=>l.trim());
    if(lines.length<2){ alert("Format invalide. Ligne 1: en-tetes, suite: donnees"); return; }
    const headers = lines[0].split(";").map(h=>h.trim().toLowerCase());
    const lignes = [];
    for(let i=1;i<lines.length;i++){
      const cols = lines[i].split(";").map(c=>c.trim());
      lignes.push({
        cuvee:   cols[headers.indexOf("cuvee")]||"",
        millesime: cols[headers.indexOf("millesime")]||"",
        format:  cols[headers.indexOf("format")]||"75",
        lieu:    cols[headers.indexOf("lieu")]||"Epernay",
        qte:     parseInt(cols[headers.indexOf("qte")])||0,
      });
    }
    setClotureForm(f=>({...f, lignes:[...f.lignes,...lignes], importCsv:""}));
  };

  // Liste complete de toutes les collections
  const ALL_COLS = [
    ["tonneaux",     setTonneaux],
    ["mouvements",   setMouvements],
    ["degustations", setDegustations],
    ["campagnes",    setCampagnes],
    ["tirages",      setTirages],
    ["assemblages",   setAssemblages],
    ["vendanges",    setVendanges],
    ["parcelles",    setParcelles],
    ["degorgements", setDegorgements],
    ["biodynamies",  setBiodynamies],
    ["stockProduits",setStockProduits],
      ["stockBouteilles",setStockBouteilles],
    ["pdfDocs",      setPdfDocs],
    ["pdfFactures",  setPdfFactures],
    ["amendements",  setAmendements],
    ["clotures",     setClotures],
    ["campagnesClosees", (data)=>setCampagnesClosees(data.filter(d=>d.campagne).map(d=>d.campagne))],
    ["mouvementsClotures", (data)=>setMouvementsClotures(data.filter(d=>d.annee).map(d=>d.annee))],
      ["coiffes",        setCoiffesStock],
    ["traitements",  setTraitements],
    ["cuvesCuverie",  setCuvesCuverie],
    ["riRequis",      setRiRequis],
    ["degresRatafia", setDegresRatafia],
    ["surfacesExploitees", setSurfacesExploitees],
    ["rendements",    setRendementsAnnuels],
    ["apportsParcelles", setApportsParcelles],
    ["analyses",      setAnalyses],
    ["reglagesAnalyses", setReglagesAnalyses],
  ];

  // complet = true : relit aussi les PDF (lourds). Sinon on ne relit que les données légères.
  const COLS_LOURDES = ["pdfDocs","pdfFactures"];
  const refreshFromFirebase = async (complet=false) => {
    if(typeof complet!=="boolean") complet = false;
    let ok = true;
    for(const [col, setter] of ALL_COLS) {
      if(!complet && COLS_LOURDES.includes(col)) continue;
      if(!(await fbLoad(col, setter))) ok = false;
    }
    const okDeg = await fbLoad("degustateurs", data => {
      if(data.length>0 && data[0].liste) setDegustateurs(data[0].liste);
    });
    if(ok && okDeg){ FB_LECTURE_OK = true; setFbErreur(""); }
    else { FB_LECTURE_OK = false; setFbErreur(FB_DERNIERE_ERREUR || "erreur de lecture"); }
  };

  // Chargement initial + polling toutes les 10s
  useEffect(()=>{
    refreshFromFirebase(true).then(()=>setFirebaseLoaded(true));
    getDocs(collection(db,"traitements")).then(s=>{
      if(s.empty && FB_LECTURE_OK){ HIST_TRAITEMENTS.forEach(t=>{ const id=`hist_${t.campagne}_${t.numero}`; fbSave("traitements",id,{...t,id}).catch(()=>{}); }); }
    }).catch(e=>console.error("lecture traitements", e));
    // Relecture toutes les 60 s (au lieu de 10 s) et seulement si la page est visible : beaucoup moins de lectures Firebase
    const interval = setInterval(()=>{ if(!document.hidden) refreshFromFirebase(false); }, 60000);
    return () => clearInterval(interval);
  }, []);

  const getTonneau = (id) => tonneaux.find(t=>t.id===id);
  // Surface totale de l'exploitation pour une campagne (base du ratio azote/ha). Par defaut : somme des surfaces des parcelles.
  const surfaceExploiteeDefaut = () => Math.round(parcelles.reduce((s,p)=>s+(parseFloat(p.surface)||0),0)*10000)/10000;
  const getSurfaceExploitee = (camp) => {
    const r = surfacesExploitees.find(x=>x.campagne===String(camp));
    return r&&parseFloat(r.surface)>0 ? parseFloat(r.surface) : surfaceExploiteeDefaut();
  };
  const modifierSurfaceExploitee = (camp) => {
    const actuelle = getSurfaceExploitee(camp);
    const v = window.prompt(`Surface totale exploitée pour la campagne ${camp} (ha) :\n(par défaut : somme de vos parcelles = ${surfaceExploiteeDefaut()} ha)`, String(actuelle));
    if(v===null) return;
    const surface = parseFloat(String(v).replace(",","."));
    if(!(surface>0)) return alert("Surface invalide.");
    const doc = {id:"surf_"+camp, campagne:String(camp), surface:String(surface)};
    setSurfacesExploitees(prev=>[...prev.filter(x=>x.campagne!==String(camp)), doc]);
    fbSave("surfacesExploitees", doc.id, doc);
  };
  // Statut BIO d'un marc : derive de la certification des parcelles, sauf si declasse manuellement en non BIO.
  const isBioVendange = (v) => {
    if(v.declasseNonBio) return false;
    const ids = v.parcelleIds&&v.parcelleIds.length>0 ? v.parcelleIds : (v.parcelleId?[v.parcelleId]:[]);
    return ids.length>0 && ids.every(id=>parcelles.find(p=>p.id===id)?.certification==="BIO");
  };
  // Renvoie le cepage si toutes les parcelles du marc partagent exactement le meme cepage unique (ex. "Chardonnay"), sinon null.
  const cepageUniqueVendange = (v) => {
    const ids = v.parcelleIds&&v.parcelleIds.length>0 ? v.parcelleIds : (v.parcelleId?[v.parcelleId]:[]);
    if(ids.length===0) return null;
    const cepages = [...new Set(ids.map(id=>parcelles.find(p=>p.id===id)?.cepage?.trim()).filter(Boolean))];
    if(cepages.length===1 && !cepages[0].includes("+")) return cepages[0];
    return null;
  };
  const degsActifs = degustateurs.filter(d=>d.actif).map(d=>d.nom);
  const toggleActif = (i) => setDegustateurs(prev=>prev.map((d,j)=>j===i?{...d,actif:!d.actif}:d));

  // Appellations vins clairs dynamiques (une par millésime présent dans les données)
  const vinsClairsAnnes = [...new Set(
    tonneaux.filter(t=>t.appellation&&t.appellation.startsWith("vins_clairs"))
      .map(t=>t.appellation)
  )].sort();
  // Toutes les appellations disponibles pour les filtres
  const allAppellations = [...vinsClairsAnnes, "vins_reserve","ri","coteaux","ratafia"];
  // Passer un fût en réserve
  const passerEnReserve = (id) => {
    setTonneaux(prev=>prev.map(t=>{ if(t.id===id){ const u={...t,appellation:"vins_reserve"}; saveTonneau(u); return u; } return t; }));
  };
  const pct = (t) => Math.round((t.contenuActuel/t.volume)*100);
  const denominations = [...new Set(tonneaux.map(t=>t.denomination))].sort();

  // Notes résumé pour un fût
  // ======================= CAMPAGNES D'UN FÛT =======================
  // Une campagne = un vin dans le fût, du remplissage jusqu'à sa sortie (assemblage, tirage, soutirage, vidange).
  // Elles sont reconstruites à partir des mouvements, assemblages et tirages ; chaque note de dégustation
  // est rattachée à la campagne en cours à sa date.
  const futEstVide = (t) => !t || t.statut==="vide" || !(parseFloat(t.contenuActuel)>0);
  // Noms de vin saisis : liste {date, nom} sur le fût = « le vin présent dans le fût à cette date ».
  // (Ancrés sur une date pour rester justes si l'historique des mouvements est complété plus tard.)
  const dansCampagne = (date, c) => date && (c.debut==null || date>=c.debut) && (c.fin==null || date<=c.fin);
  const entreeSaisiePourCampagne = (t, c) => {
    const l = (t?.vinsNommes||[]).filter(v=>dansCampagne(v.date, c));
    if(l.length) return l[l.length-1];
    return t?.nomsVins?.[c.cle] ? {nom:t.nomsVins[c.cle]} : null;   // ancien format (clé de campagne)
  };
  const nomSaisiPourCampagne = (t, c) => entreeSaisiePourCampagne(t, c)?.nom || "";
  const ancreCampagne = (c, annee) => {
    const notes = c.notes.map(n=>String(n.date||"").slice(0,10)).filter(Boolean).filter(d=>!annee || d.startsWith(annee));
    if(notes.length) return notes[0];
    if(annee){ const a = `${annee}-06-30`; if(dansCampagne(a,c)) return a;
      const deb = c.debut && c.debut>`${annee}-01-01` ? c.debut : `${annee}-01-01`; if(dansCampagne(deb,c)) return deb; }
    return c.debut || c.fin || new Date().toISOString().slice(0,10);
  };
  const avecNomVin = (t, c, nom, ancre) => {
    const dedans = (t.vinsNommes||[]).filter(v=>dansCampagne(v.date, c));
    const autres = (t.vinsNommes||[]).filter(v=>!dansCampagne(v.date, c));
    const nomsVins = {...(t.nomsVins||{})}; delete nomsVins[c.cle];
    // on garde le millésime (vendange) déjà connu pour ce vin : il sert à séparer les campagnes
    const mill = dedans.map(v=>v.millesime).filter(Boolean).pop();
    const ancreF = dedans.length ? dedans[dedans.length-1].date : ancre;
    return {...t, nomsVins, vinsNommes: nom ? [...autres, {date:ancreF, nom, ...(mill?{millesime:mill}:{})}] : autres};
  };
  // Dates réelles d'une campagne : début = 1er jour des vendanges de l'année (marcs saisis dans Vendanges),
  // fin = tirage des vins de cette vendange. À défaut de données : 1er septembre.
  const premierJourVendangeParAn = React.useMemo(()=>{
    const m = {};
    vendanges.forEach(v=>{ const d=String(v.date||"").slice(0,10); if(!d) return; const y=d.slice(0,4); if(!m[y] || d<m[y]) m[y]=d; });
    return m;
  }, [vendanges]);
  const debutVendange = (Y) => premierJourVendangeParAn[String(Y)] || `${Y}-09-01`;
  const veilleDe = (d) => { const x=new Date(d+"T12:00:00"); x.setDate(x.getDate()-1); return x.toISOString().slice(0,10); };
  // Période où l'on déguste le vin de la vendange Y : de ses vendanges jusqu'à la veille des vendanges suivantes
  const periodeVendange = (Y) => ({du:debutVendange(Y), au:veilleDe(debutVendange(parseInt(Y)+1))});
  const vendangeEnCours = () => { const auj=new Date().toISOString().slice(0,10); const a=parseInt(auj.slice(0,4)); return auj>=debutVendange(a) ? a : a-1; };
  // Cépage d'un fût d'après son (ses) n° de marc : parcelles de la vendange de ce marc (année = millésime du vin).
  // Sans marc retrouvé dans les vendanges, on garde le cépage enregistré sur le fût.
  const cepageDuFut = (t) => {
    if(!t || t.statut==="vide") return "";
    const marcs = String(t.marc||"").split(/[,;/+]|\s+et\s+|\s+/).map(x=>x.trim()).filter(Boolean);
    const cepages = [];
    marcs.forEach(mc=>{
      const vs = vendanges.filter(v=>String(v.numeroMarc||"").trim()===mc && (!t.millesime || String(v.date||"").slice(0,4)===String(t.millesime)));
      vs.forEach(v=>{ const ids = v.parcelleIds?.length ? v.parcelleIds : (v.parcelleId ? [v.parcelleId] : []);
        ids.forEach(id=>{ const c = parcelles.find(pc=>pc.id===id)?.cepage; if(c) String(c).split("+").map(x=>x.trim()).filter(Boolean).forEach(x=>{ if(!cepages.includes(x)) cepages.push(x); }); }); });
    });
    return cepages.length ? cepages.join(" + ") : (t.cepage||"");
  };

  const campagnesParFut = React.useMemo(()=>{
    const jour = (d) => String(d||"").slice(0,10);
    const nomContenant = (id) => !id ? "?" : String(id).startsWith("cuve_") ? (cuvesCuverie.find(c=>c.id===String(id).replace("cuve_",""))?.nom||id) : id;
    const ev = {};
    const push = (f, e) => { if(!f || String(f).startsWith("cuve_") || !e.date) return; (ev[f] ||= []).push(e); };
    const infoEntonnage = (m) => {
      const marcs = (m.marcsSources||[]).map(x=>x.marc).filter(Boolean);
      const marcTxt = marcs.length ? marcs : ((m.notes||"").match(/Marc ([0-9+ ]+)/)?.[1]||"").split("+").map(x=>x.trim()).filter(Boolean);
      const parcs = [...new Set(marcTxt.flatMap(mc=>{ const v=vendanges.find(v=>String(v.numeroMarc)===String(mc)); const ids=v?(v.parcelleIds?.length?v.parcelleIds:(v.parcelleId?[v.parcelleId]:[])):[]; return ids.map(id=>parcelles.find(pc=>pc.id===id)?.nom).filter(Boolean); }))];
      const an = jour(m.date).slice(0,4);
      return { nom: [m.cuveeCreee, `Vins clairs ${an}`].filter(Boolean).join(" · ") + (marcTxt.length?` · marc ${marcTxt.join(" + ")}${parcs.length?` (${parcs.join(", ")})`:""}`:""), mill: an };
    };
    mouvements.forEach(m=>{
      const d = jour(m.date); if(!d) return;
      if(m.futDest && !m.isCuveSrc){
        if(m.type==="entonnage"){ const i=infoEntonnage(m); push(m.futDest,{date:d,kind:"in",txt:`entonnage depuis ${nomContenant(m.entonnageCuveId?("cuve_"+m.entonnageCuveId):"")}`.replace(" depuis ?",""),nomVin:i.nom,mill:i.mill}); }
        else if(m.type==="remplissage") push(m.futDest,{date:d,kind:"in",txt:"remplissage"});
        else if(m.type==="soutirage") push(m.futDest,{date:d,kind:"in",txt:`soutirage depuis ${nomContenant(m.futSource?.[0])}`});
      }
      if(["soutirage","vidange","distillerie","assemblage"].includes(m.type)){
        (m.futSource||[]).forEach(f=>push(f,{date:d,kind:"out",vol:parseFloat(m.volume)||null,
          txt: m.type==="soutirage"?`soutiré vers ${nomContenant(m.futDest)}`:m.type==="distillerie"?"envoyé en distillerie":m.type==="assemblage"?"assemblage":"vidé"}));
      }
    });
    const lotsTirage = (t) => [t.lot75, t.lotMagnum, t.lotJeroboam].filter(Boolean).join(", ");
    const descTirage = (t) => `tirage « ${t.cuvee||"?"} »${lotsTirage(t)?` (lot ${lotsTirage(t)})`:""}`;
    // Tirage qui a utilisé la cuve de l'assemblage (le lot de ce vin)
    const tirageDuLot = (a) => {
      const cuves = [a.destTirageId, a.cuveAssemblageId].filter(Boolean);
      const d = jour(a.date);
      return tirages.filter(t=>cuves.includes(t.cuveSourceId) && jour(t.date) && jour(t.date)>=d)
        .sort((x,y)=>jour(x.date).localeCompare(jour(y.date)))[0] || null;
    };
    assemblages.forEach(a=>{
      const d = jour(a.date); if(!d) return;
      const tl = tirageDuLot(a);
      (a.sources||[]).filter(x=>x.id && x.type!=="cuve").forEach(x=>push(x.id,{date:d,kind:"out",vol:parseFloat(x.volume)||null,
        txt:`assemblage « ${a.nomCuvee||"?"} »`,
        ...(tl?{dateLot:jour(tl.date), txtLot:`${descTirage(tl)} — via l'assemblage « ${a.nomCuvee||"?"} » du ${fmt(d)}`}:{})}));
      [...(a.destRetours||[]),...(a.destRetoursRI||[]).map(r=>({...r,ri:true}))].filter(r=>r.id).forEach(r=>
        push(r.id,{date:d,kind:"in",txt:`retour d'assemblage « ${a.nomCuvee||"?"} »${r.ri?" (RI)":""}`,nomVin:`${a.nomCuvee||"Assemblage"}${r.ri?" (réserve)":""}`}));
    });
    tirages.forEach(t=>{
      const d = jour(t.date); if(!d) return;
      (t.futsSources||[]).forEach(f=>push(f,{date:d,kind:"out",vol:parseFloat(t.futsSourcesVolumes?.[f])||null,txt:descTirage(t)}));
    });
    const res = {};
    const futIds = new Set([...tonneaux.map(t=>t.id), ...degustations.map(d=>d.futId)]);
    futIds.forEach(fid=>{
      const t = tonneaux.find(x=>x.id===fid);
      const cap = parseFloat(t?.volume)||0;
      const evs0 = (ev[fid]||[]).sort((a,b)=>a.date.localeCompare(b.date) || (a.kind==="out"?-1:1));
      evs0.forEach(e=>{
        if(!e.dateLot) return;
        const prochaineEntree = evs0.find(x=>x.kind==="in" && x.date>e.date);
        if(!prochaineEntree || e.dateLot < prochaineEntree.date){ e.date = e.dateLot; e.txt = e.txtLot; }
      });
      const evs = evs0.sort((a,b)=>a.date.localeCompare(b.date) || (a.kind==="out"?-1:1));
      const camps = []; let cur = null;
      evs.forEach(e=>{
        if(e.kind==="in"){
          if(!cur || cur.ferme){ cur={debut:e.date, entree:e.txt, nomEntree:e.nomVin||"", millEntree:e.mill||"", fin:null, sortie:"", sortiesPartielles:[], ferme:false, notes:[]}; camps.push(cur); }
        } else {
          if(!cur){ cur={debut:null, entree:"", nomEntree:"", millEntree:"", fin:null, sortie:"", sortiesPartielles:[], ferme:false, notes:[]}; camps.push(cur); }
          const totale = !e.vol || !cap || e.vol >= cap*0.8;
          if(totale){ cur.fin=e.date; cur.sortie=e.txt; cur.ferme=true; }
          else cur.sortiesPartielles.push(`${e.txt} le ${fmt(e.date)} (${e.vol} L)`);
        }
      });
      const vide = futEstVide(t);
      if(!camps.length) camps.push({debut:null, entree:"", nomEntree:"", millEntree:"", fin:null, sortie:"", sortiesPartielles:[], ferme:vide, notes:[]});
      // Fichiers de traçabilité importés : si une même campagne contient des vins de vendanges différentes
      // (entonnage non enregistré), on la coupe au 1er septembre de la vendange suivante.
      const nomsMill = (t?.vinsNommes||[]).filter(v=>v.millesime).sort((a,b)=>String(a.date).localeCompare(String(b.date)));
      // Le contenu actuel du fût compte aussi comme un vin de sa vendange
      if(!vide && t?.denomination && parseInt(t.millesime) && nomsMill.length && !nomsMill.some(v=>String(v.millesime)===String(parseInt(t.millesime))))
        nomsMill.push({date:new Date().toISOString().slice(0,10), nom:t.denomination, millesime:parseInt(t.millesime), actuel:true});
      if(nomsMill.length && camps[0].debut && nomsMill[0].date < camps[0].debut)
        camps.unshift({debut:null, entree:"", nomEntree:"", millEntree:"", fin:veilleDe(camps[0].debut), sortie:`fin de la campagne ${nomsMill.filter(v=>v.date<camps[0].debut).pop().millesime}`, sortiesPartielles:[], ferme:true, notes:[]});
      if(nomsMill.length>1){
        const nrm = (x)=>String(x||"").toUpperCase().replace(/[^A-Z0-9]/g,"");
        // Vins qui restent plusieurs années dans le même fût : pas de coupure s'ils gardent le même nom
        const vieillit = (n)=>/RATAFIA|VDR|R[EÉ]SERVE|PERP[EÉ]TU|SOLERA/i.test(n||"");
        const veille = (d)=>{ const x=new Date(d+"T12:00:00"); x.setDate(x.getDate()-1); return x.toISOString().slice(0,10); };
        for(let ci=0; ci<camps.length; ci++){
          const c = camps[ci];
          const dedans = nomsMill.filter(v=>(c.debut==null||v.date>=c.debut) && (c.fin==null||v.date<=c.fin));
          for(let k=1;k<dedans.length;k++){
            const memeNom = nrm(dedans[k].nom)===nrm(dedans[k-1].nom);
            if(memeNom && (String(dedans[k].millesime)===String(dedans[k-1].millesime) || vieillit(dedans[k].nom))) continue;
            let b = debutVendange(dedans[k].millesime);
            if(b<=dedans[k-1].date || b>dedans[k].date) b = dedans[k].date;
            if((c.debut&&b<=c.debut) || (c.fin&&b>c.fin)) continue;
            // Années importées (fichiers de traçabilité) : campagne Y = des vendanges Y à la veille des vendanges suivantes
            const suite = {...c, debut:b, entree:`vendanges ${dedans[k].millesime}`, nomEntree:"", millEntree:"", sortiesPartielles:[], notes:[]};
            c.fin = veille(b); c.sortie = `fin de la campagne ${dedans[k-1].millesime}`;
            c.ferme = true;
            camps.splice(ci+1, 0, suite);
            break; // la suite sera examinée au tour suivant
          }
        }
      }
      // Un vin clair d'une vendange passée ne peut plus être le vin actuel d'un fût plein : la vendange suivante a eu lieu.
      // Vendange en cours = celle de l'année une fois ses vendanges commencées, sinon celle de l'année précédente.
      {
        const vEnCours = vendangeEnCours();
        const dernierNom = (t?.vinsNommes||[]).filter(v=>v.millesime).sort((a,b)=>String(a.date).localeCompare(String(b.date))).pop();
        const derC = camps[camps.length-1];
        const Y1 = dernierNom ? parseInt(dernierNom.millesime)+1 : 0;
        const b = Y1 ? debutVendange(Y1) : "";
        if(!vide && dernierNom && !derC.ferme && Y1 <= vEnCours
           && !/RATAFIA|VDR|R[EÉ]SERVE|PERP[EÉ]TU|SOLERA/i.test(dernierNom.nom||"")
           && (derC.debut==null || derC.debut < b) && (derC.debut==null || dernierNom.date>=derC.debut)){
          derC.fin = veilleDe(b); derC.sortie = `fin de la campagne ${Y1-1}`;
          derC.ferme = true;
          camps.push({debut:b, entree:`vendanges ${Y1}${Y1<vEnCours?` (ou suivantes)`:""} — entonnage non enregistré`, nomEntree:"", millEntree:"", vendangeDeduite:Y1,
            fin:null, sortie:"", sortiesPartielles:[], ferme:false, notes:[]});
        }
      }
      // Campagne sans date d'entrée : elle commence aux vendanges du millésime connu par le fichier de traçabilité
      camps.forEach((c,i)=>{
        if(c.debut!=null) return;
        const e = (t?.vinsNommes||[]).filter(v=>v.millesime && (c.fin==null||v.date<=c.fin)).sort((a,b)=>String(a.date).localeCompare(String(b.date)))[0];
        if(!e || /RATAFIA|VDR|R[EÉ]SERVE|PERP[EÉ]TU|SOLERA/i.test(e.nom||"")) return;
        const d0 = debutVendange(e.millesime);
        if(d0<=e.date && (i===0 || !camps[i-1].fin || d0>camps[i-1].fin)){ c.debut = d0; c.entree = c.entree || `vendanges ${e.millesime}`; }
      });
      const der = camps[camps.length-1];
      if(!vide && der.ferme){
        // Fût plein sans entrée enregistrée depuis la dernière sortie : le nouveau vin date des vendanges en cours
        const vc = vendangeEnCours(), dv = debutVendange(vc);
        const deduite = !der.fin || dv > der.fin;
        camps.push({debut: deduite ? dv : der.fin, entree: deduite ? `vendanges ${vc} — entonnage non enregistré` : "remplissage non enregistré",
          nomEntree:"", millEntree:"", ...(deduite?{vendangeDeduite:vc}:{}), fin:null, sortie:"", sortiesPartielles:[], ferme:false, notes:[]});
      }
      if(vide && !camps[camps.length-1].ferme){ const c=camps[camps.length-1]; c.ferme=true; c.fin=t?.dernierVin?.dateVidage||null; c.sortie=c.sortie||"fût vidé"; }
      // Notes : rattachées à la campagne commencée le plus récemment avant (ou le jour de) la dégustation
      const notes = degustations.filter(d=>d.futId===fid).sort((a,b)=>String(a.date||"").localeCompare(String(b.date||"")));
      if(notes.some(n=>n.date && camps[0].debut && jour(n.date)<camps[0].debut))
        camps.unshift({debut:null, entree:"", nomEntree:"", millEntree:"", fin:camps[0].debut, sortie:"", sortiesPartielles:[], ferme:true, notes:[]});
      notes.forEach(n=>{
        const D = jour(n.date);
        let c = camps[0];
        camps.forEach(x=>{ if(x.debut===null || (D && x.debut<=D)) c = x; });
        if(!D) c = camps[camps.length-1];
        c.notes.push(n);
      });
      // Nom du vin de chaque campagne
      camps.forEach((c,i)=>{
        c.cle = c.debut || `avant_${c.fin||"?"}`;
        c.actuelle = !vide && i===camps.length-1;
        const derniere_fermee = vide ? i===camps.length-1 : i===camps.length-2;
        const snap = c.notes.filter(n=>n.vinDenomination);
        const entreeSaisie = entreeSaisiePourCampagne(t, c);
        const nomManuel = entreeSaisie?.nom || "";
        const camp = campagnes.filter(x=>x.futId===fid && String(x.annee)===String((c.debut||c.notes[0]?.date||"").slice(0,4)))[0];
        let nom="", mill="", source="";
        if(nomManuel){ nom=nomManuel; mill=entreeSaisie.millesime?String(entreeSaisie.millesime):""; source=entreeSaisie.source==="import"?`fichier de traçabilité ${entreeSaisie.millesime||""}`.trim():"nom saisi"; }
        else if(snap.length){ nom=snap[0].vinDenomination; mill=snap[0].vinMillesime||""; source="enregistré avec les notes"; }
        else if(c.actuelle && t?.denomination && !(c.vendangeDeduite && parseInt(t.millesime) && parseInt(t.millesime)<c.vendangeDeduite)){ nom=t.denomination; mill=t.millesime||""; source="contenu actuel du fût"; }
        else if(c.vendangeDeduite){ nom=""; mill=String(c.vendangeDeduite); source=""; }
        else if(derniere_fermee && t?.dernierVin?.denomination){ nom=t.dernierVin.denomination; mill=t.dernierVin.millesime||""; source=`contenu du fût avant son vidage${t.dernierVin.dateVidage?` du ${fmt(t.dernierVin.dateVidage)}`:""}`; }
        else if(camp){ nom=camp.denomination; mill=camp.millesime||""; source=`campagne ${camp.annee} du fût`; }
        else if(c.nomEntree){ nom=c.nomEntree; mill=c.millEntree||""; source=c.entree; }
        c.nom = nom || (c.vendangeDeduite ? `Vendange ${c.vendangeDeduite} — vin à nommer` : "Vin non identifié");
        c.identifie = !!nom;
        c.mill = mill || ((c.nom.match(/(?:vins clairs |· )(\d{4})\b/i)||[])[1]) || "";
        c.source = source;
        const moy = (arr)=>arr.length?arr.reduce((a,b)=>a+b,0)/arr.length:null;
        c.ng = moy(c.notes.map(n=>n.noteG).filter(Boolean));
        c.nb = moy(c.notes.map(n=>n.boise).filter(Boolean));
        c.nl = moy(c.notes.map(n=>n.longueur).filter(Boolean));
        c.index = i;
      });
      res[fid] = camps;
    });
    // index note -> campagne
    const parNote = {};
    Object.entries(res).forEach(([fid,camps])=>camps.forEach(c=>c.notes.forEach(n=>{ parNote[n.id]={fid,camp:c}; })));
    return {parFut:res, parNote};
  }, [mouvements, degustations, tonneaux, assemblages, tirages, campagnes, vendanges, parcelles, cuvesCuverie, premierJourVendangeParAn]);
  const campagnesDuFut = (futId) => campagnesParFut.parFut[futId] || [];
  // Note moyenne d'un fût, toutes campagnes : moyenne des moyennes de chaque campagne (chaque vin compte pour 1),
  // recalculée automatiquement à chaque dégustation
  const noteMoyenneFut = (futId) => {
    const camps = campagnesDuFut(futId).filter(c=>c.ng!=null);
    if(!camps.length) return null;
    const moy = camps.reduce((a,c)=>a+c.ng,0)/camps.length;
    const moyDe = (k) => { const v=campagnesDuFut(futId).map(c=>c[k]).filter(x=>x!=null); return v.length ? v.reduce((a,b)=>a+b,0)/v.length : null; };
    return {moy, boise:moyDe("nb"), longueur:moyDe("nl"), nbCampagnes:camps.length, nbNotes:camps.reduce((a,c)=>a+c.notes.filter(n=>n.noteG).length,0),
      min:Math.min(...camps.map(c=>c.ng)), max:Math.max(...camps.map(c=>c.ng))};
  };
  const couleurNote = (v) => v==null?"#9a8870":v>=4?"#1a7a40":v>=3?"#8B7355":"#cc6622";
  // Place de chaque fût au palmarès (toutes campagnes) : {futId: {moy:{rang,total}, boise:{...}, longueur:{...}}}
  const rangsPalmares = React.useMemo(()=>{
    const res = {};
    const liste = tonneaux.map(t=>({id:t.id, nm:noteMoyenneFut(t.id)})).filter(x=>x.nm);
    ["moy","boise","longueur"].forEach(k=>{
      const tri = liste.filter(x=>x.nm[k]!=null).sort((a,b)=>b.nm[k]-a.nm[k]);
      tri.forEach((x,i)=>{
        // ex aequo : même rang
        const rang = i>0 && tri[i-1].nm[k]===x.nm[k] ? res[tri[i-1].id][k].rang : i+1;
        (res[x.id] ||= {})[k] = {rang, total:tri.length};
      });
    });
    return res;
  }, [campagnesParFut, tonneaux]);
  const campagneDeNote = (d) => campagnesParFut.parNote[d.id]?.camp || null;
  // ===== Analyses de laboratoire =====
  // Une analyse est rattachée, par sa date, au vin présent dans le fût (même logique de campagnes que les dégustations)
  const SEUILS_ANA_DEFAUT = {avVigilance:0.40, avMax:0.50, so2lMin:10, so2tMax:60, phMin:2.90, maloFinie:0.3, sucresFinFa:2};
  const seuilsAna = {...SEUILS_ANA_DEFAUT, ...(reglagesAnalyses.find(r=>r.id==="seuils")||{})};
  const campagneAnneeDe = (d) => { const x=String(d||"").slice(0,10); if(!/^\d{4}-/.test(x)) return null; const Y=parseInt(x.slice(0,4)); return x>=debutVendange(Y)?Y:Y-1; };
  const maloFinieParValeur = (a) => a.valeurs?.malique!=null && (String(a.bruts?.malique||"").trim().startsWith("<") || a.valeurs.malique<=seuilsAna.maloFinie);
  const statutMaloDe = (a) => a.statutManuel || a.statutLabo || (maloFinieParValeur(a) ? "terminee" : null);
  const faFinieParValeur = (a) => a.valeurs?.sucres!=null && (String(a.bruts?.sucres||"").trim().startsWith("<") || a.valeurs.sucres<=seuilsAna.sucresFinFa);
  const statutFaDe = (a) => a.statutFaManuel || a.statutFaLabo || (a.valeurs?.sucres!=null ? (faFinieParValeur(a) ? "terminee" : "en_cours") : null);
  const sourceStatutFa = (a) => a.statutFaManuel ? "statut corrigé à la main" : a.statutFaLabo ? "d'après le commentaire du labo" : a.valeurs?.sucres!=null ? `déduit des sucres (terminée si ≤ ${seuilsAna.sucresFinFa} g/L)` : "statut non indiqué";
  // Analyse concernée par le suivi de la malo / de la fermentation alcoolique
  const estAnaMalo = (a) => a.valeurs?.malique!=null || !!a.statutLabo || !!a.statutManuel;
  const estAnaFa = (a) => a.valeurs?.sucres!=null || a.valeurs?.densite!=null || !!a.statutFaLabo || !!a.statutFaManuel;
  const sourceStatutMalo = (a) => a.statutManuel ? "statut corrigé à la main" : a.statutLabo ? "d'après le commentaire du labo" : maloFinieParValeur(a) ? `déduit : acide malique ≤ ${seuilsAna.maloFinie} g/L` : "statut non indiqué par le labo";
  const alertesAnalyse = (a) => {
    const v=a.valeurs||{}, r=[];
    if(v.av!=null && v.av>=seuilsAna.avMax) r.push({k:"av", txt:`Acidité volatile ${v.av} (seuil ${seuilsAna.avMax})`});
    if(v.so2t!=null && v.so2t>=seuilsAna.so2tMax) r.push({k:"so2t", txt:`SO₂ total ${v.so2t} mg/L (seuil ${seuilsAna.so2tMax})`});
    if(v.ph!=null && v.ph<seuilsAna.phMin) r.push({k:"ph", txt:`pH ${v.ph} (seuil ${seuilsAna.phMin})`});
    (a.commentaires||[]).forEach(c=>{ if(!/malolactique/i.test(c) && /volatil|trop|anormal|[ée]lev|attention|alt[ée]r|d[ée]viation|acescence/i.test(c)) r.push({k:"labo", txt:`Labo : ${c}`}); });
    return r;
  };
  const dateReanalyse = (a) => { if(!a.reanalyseJours || !a.date) return null; const x=new Date(String(a.date).slice(0,10)+"T12:00:00"); x.setDate(x.getDate()+a.reanalyseJours); return x.toISOString().slice(0,10); };
  const nomContenantAna = (id) => String(id||"").startsWith("cuve_") ? (cuvesCuverie.find(c=>c.id===String(id).slice(5))?.nom || id) : id;
  const campagneAnalyse = (a) => {
    const camps = campagnesDuFut(a.futId); if(!camps.length) return null;
    const D = String(a.date||"").slice(0,10); let c = camps[0];
    camps.forEach(x=>{ if(x.debut===null || (D && x.debut<=D)) c = x; });
    return c;
  };
  // Vin présent dans un fût à une date donnée (même logique de campagnes que les dégustations)
  const vinDuFutAuJour = (futId, date) => { const c = campagneAnalyse({futId, date}); return c && c.identifie ? `${c.nom}${c.mill && !String(c.nom).includes(String(c.mill)) ? ` · ${c.mill}` : ""}` : ""; };
  const triDateAna = (a,b) => String(a.date||"").localeCompare(String(b.date||"")) || String(a.echantillon||"").localeCompare(String(b.echantillon||""));
  const analysesDuFut = (futId) => analyses.filter(a=>a.futId===futId).sort(triDateAna);
  const analysesCampagneFut = (futId, camp) => analysesDuFut(futId).filter(a=>campagneAnalyse(a)?.cle===camp.cle);
  const derniereAnalyseActuelle = (futId, f=()=>true) => { const l=analysesDuFut(futId).filter(a=>f(a) && campagneAnalyse(a)?.actuelle); return l[l.length-1]||null; };
  const fmtValAna = (a, k) => { if(a.bruts?.[k]) return a.bruts[k].replace(/\s*\((LQ|LD)\)/,""); const v=a.valeurs?.[k]; if(v==null) return "-"; const p=PARAMS_ANALYSE.find(p=>p.k===k); return p ? Number(v).toFixed(p.dec) : String(v); };
  const numFutTri = (id) => { const m=String(id).match(/^(\d+)(?:\.(\d+))?/); return m ? parseInt(m[1])*1000+parseInt(m[2]||0) : 1e9; };
  const BadgeMalo = ({st, title, petit, statuts, prefixe}) => {
    if(!st) return <span style={{fontSize:petit?"10px":"11px",color:"#9a8870"}} title={title||"Statut non indiqué"}>{prefixe?`${prefixe} : `:""}—</span>;
    const m=(statuts||STATUTS_MALO)[st]; if(!m) return null;
    return <span title={title} style={{display:"inline-flex",alignItems:"center",gap:"3px",fontSize:petit?"10px":"11px",background:m.bg,color:m.c,borderRadius:"10px",padding:petit?"0 6px":"1px 8px",fontWeight:600,whiteSpace:"nowrap"}}>{m.ic} {prefixe?`${prefixe} : `:""}{m.lbl}</span>;
  };
  // Petite courbe d'un paramètre (malique par défaut) au fil des analyses
  const CourbeMalique = ({liste, w=150, h=36, k="malique"}) => {
    const pts = liste.filter(a=>a.valeurs?.[k]!=null);
    if(pts.length<2) return null;
    const seuil = k==="malique" ? seuilsAna.maloFinie : k==="sucres" ? seuilsAna.sucresFinFa : null;
    const vals = pts.map(a=>a.valeurs[k]);
    const min = k==="densite" ? Math.min(...vals) : 0, max = Math.max(...vals, seuil??0, min+0.0001);
    const x = (i) => 6 + i*(w-12)/(pts.length-1), y = (v) => h-6 - ((v-min)/(max-min||1))*(h-12);
    const coul = (a) => k==="malique" ? STATUTS_MALO[statutMaloDe(a)]?.c : (k==="sucres"||k==="densite") ? STATUTS_FA[statutFaDe(a)]?.c : null;
    const ip = infoParam(k, pts.find(a=>a.libelles?.[k]));
    return (
      <svg width={w} height={h} style={{display:"block"}}>
        <title>{`Évolution : ${ip.lbl}${seuil!=null?" (pointillés : seuil de fin de fermentation)":""}`}</title>
        {seuil!=null&&<line x1="6" x2={w-6} y1={y(seuil)} y2={y(seuil)} stroke="#1a7a40" strokeDasharray="3 3" strokeWidth="0.8" opacity="0.6"/>}
        <polyline points={pts.map((a,i)=>`${x(i)},${y(a.valeurs[k])}`).join(" ")} fill="none" stroke="#8B7355" strokeWidth="1.6"/>
        {pts.map((a,i)=><circle key={a.id||i} cx={x(i)} cy={y(a.valeurs[k])} r="2.6" fill={coul(a)||"#8B7355"}><title>{`${fmt(a.date)} : ${fmtValAna(a,k)}${ip.u?` ${ip.u}`:""}`}</title></circle>)}
      </svg>
    );
  };
  const futNormAna = (v) => tonneaux.find(t=>cleFut(t.id)===cleFut(v))?.id || String(v||"").trim();
  const lireFichierBase64 = (file) => new Promise((ok,ko)=>{ const r=new FileReader(); r.onload=e=>ok(e.target.result); r.onerror=ko; r.readAsDataURL(file); });
  const importerBulletinAnalyses = async (file) => {
    if(!file) return;
    setImportAnaEnCours(true);
    try {
      const pages = await lirePdfTextePositionne(file);
      const b = analyserBulletinLabo(pages);
      if(!b.echantillons.length){ alert("Aucun échantillon trouvé dans ce PDF. Est-ce bien un bulletin d'analyses du laboratoire ?"); setImportAnaEnCours(false); return; }
      const ids = tonneaux.map(t=>t.id);
      const lignes = b.echantillons.map((e,i)=>{ const f=futDepuisRefLabo(e.refVin, ids, cleFut); return {key:`${e.echantillon||"x"}_${i}`, e, futId:f.futId, designation:designationRefLabo(e.refVin,f.token), statut:e.statutLabo||"", statutFa:e.statutFa||"", inclure:true}; });
      const date = b.date || lignes[0]?.e.dateReception || new Date().toISOString().slice(0,10);
      const deja = b.rapport ? analyses.filter(a=>a.rapport===b.rapport).length : 0;
      setImportAna({nomFichier:file.name, file, rapport:b.rapport, date, labo:b.labo||"Laboratoire", lignes, deja, joindrePdf:true, taille:file.size});
    } catch(err){
      console.error(err);
      alert("Le PDF n'a pas pu être lu : "+(err?.message||err)+"\n\nSi c'est la première fois, vérifiez que pdfjs-dist est installé (npm install pdfjs-dist@4.10.38).");
    }
    setImportAnaEnCours(false);
  };
  const idAnalyse = (rapport, e, i) => `ana_${String(rapport||"x").replace(/[^\w]/g,"")}_${String(e.echantillon||e.refVin||i).replace(/[^\w.]/g,"_")}`;
  const appliquerImportAnalyses = async () => {
    const imp = importAna; if(!imp) return;
    const sel = imp.lignes.filter(l=>l.inclure);
    if(!sel.length) return alert("Aucun échantillon sélectionné.");
    const sansFut = sel.filter(l=>!String(l.futId||"").trim());
    if(sansFut.length) return alert(`${sansFut.length} échantillon(s) sans fût : indiquez le fût ou décochez la ligne.`);
    setImportAnaEnCours(true);
    let pdfId = "";
    if(imp.joindrePdf && imp.file){
      if(imp.taille > 730000) alert(`Le PDF fait ${Math.round(imp.taille/1024)} Ko : trop lourd pour être joint (max ~700 Ko). Les analyses sont enregistrées sans le PDF ; compressez-le pour pouvoir le joindre.`);
      else {
        try {
          const base64 = await lireFichierBase64(imp.file);
          pdfId = `pdf_ana_${String(imp.rapport||Date.now()).replace(/[^\w]/g,"")}`;
          const pdfDoc = {id:pdfId, campagne:String(campagneAnneeDe(imp.date)||""), nom:`Bulletin ${imp.labo} n°${imp.rapport||"?"} du ${fmt(imp.date)}`, base64, dateUpload:new Date().toISOString(),
            categorie:"analyses_labo", typeDoc:"bulletin_analyse", fournisseur:imp.labo||"", dateFacture:imp.date, rapport:imp.rapport||"", nbEchantillons:sel.length, typeAnalyse:[...new Set(sel.map(l=>l.e.type).filter(Boolean))].join(", ")};
          setPdfDocs(prev=>[...prev.filter(p=>p.id!==pdfId), pdfDoc]);
          await fbSave("pdfDocs", pdfId, pdfDoc);
        } catch(err){ pdfId=""; alert("Le PDF n'a pas pu être joint ("+(err?.message||err)+"). Les analyses sont tout de même enregistrées."); }
      }
    }
    const docs = sel.map((l,i)=>({id:idAnalyse(imp.rapport,l.e,i), futId:futNormAna(l.futId), refVin:l.e.refVin, designation:l.designation||"", date:imp.date, dateReception:l.e.dateReception||"",
      labo:imp.labo||"", rapport:imp.rapport||"", echantillon:l.e.echantillon||"", produit:l.e.produit||"", type:l.e.type||"", valeurs:l.e.valeurs||{}, bruts:l.e.bruts||{}, autres:l.e.autres||{},
      commentaires:l.e.commentaires||[], statutLabo:l.e.statutLabo||null, statutManuel:(l.statut && l.statut!==(l.e.statutLabo||""))?l.statut:null, reanalyseJours:l.e.reanalyseJours||null,
      statutFaLabo:l.e.statutFa||null, statutFaManuel:(l.statutFa && l.statutFa!==(l.e.statutFa||""))?l.statutFa:null, libelles:l.e.libelles||{},
      pdfId, source:"import_pdf", importeLe:new Date().toISOString().slice(0,10)}));
    const ids = new Set(docs.map(d=>d.id));
    setAnalyses(prev=>[...prev.filter(a=>!ids.has(a.id)), ...docs]);
    try { await Promise.all(docs.map(saveAnalyse)); } catch(err){ alert("Certaines analyses n'ont pas pu être enregistrées : "+(err?.message||err)); }
    setAnaCamp(campagneAnneeDe(imp.date)); setImportAna(null); setImportAnaEnCours(false);
  };
  const enregistrerAnalyseManuelle = () => {
    const f = anaForm;
    if(!f.futId) return alert("Choisissez le fût ou la cuve analysé(e).");
    if(!f.date) return alert("Indiquez la date de l'analyse.");
    const valeurs = {}, bruts = {};
    PARAMS_ANALYSE.forEach(p=>{ const raw=String(f[p.k]??"").trim(); if(!raw) return; const v=lireValeurAnalyse(raw); if(v){ valeurs[p.k]=v.num; if(v.inf||v.sup) bruts[p.k]=v.brut; } });
    if(!Object.keys(valeurs).length && !f.statut && !f.statutFa) return alert("Saisissez au moins une valeur ou un statut (malo / FA).");
    const a = {id:`ana_man_${Date.now()}`, futId:f.futId, refVin:"", designation:"", date:f.date, dateReception:"", labo:f.labo.trim(), rapport:f.rapport.trim(), echantillon:"", produit:"", type:(f.type||"").trim()||"Saisie manuelle",
      valeurs, bruts, libelles:{}, commentaires:f.commentaire.trim()?[f.commentaire.trim()]:[], statutLabo:null, statutManuel:f.statut||null, statutFaLabo:null, statutFaManuel:f.statutFa||null, reanalyseJours:null, pdfId:"", source:"manuel"};
    setAnalyses(prev=>[...prev, a]); saveAnalyse(a);
    setAnaForm(ANA_FORM_VIDE); setShowSaisieAna(false); setAnaCamp(campagneAnneeDe(a.date));
  };
  const supprimerAnalyse = (a) => {
    if(!window.confirm(`Supprimer l'analyse du ${fmt(a.date)} (${nomContenantAna(a.futId)}) ?`)) return;
    setAnalyses(prev=>prev.filter(x=>x.id!==a.id)); deleteAnalyseFb(a.id);
  };
  const supprimerBulletin = (pdf) => {
    const liees = analyses.filter(a=>a.pdfId===pdf.id || (pdf.rapport && a.rapport===pdf.rapport));
    if(!window.confirm(`Supprimer le bulletin « ${pdf.nom} » et ses ${liees.length} analyse(s) ?`)) return;
    const ids = new Set(liees.map(a=>a.id));
    setAnalyses(prev=>prev.filter(a=>!ids.has(a.id))); liees.forEach(a=>deleteAnalyseFb(a.id));
    setPdfDocs(prev=>prev.filter(p=>p.id!==pdf.id)); fbDelete("pdfDocs", pdf.id);
  };
  const changerStatutAnalyse = (a, st, quoi="malo") => {
    const maj = quoi==="fa" ? {...a, statutFaManuel: st && st!==a.statutFaLabo ? st : null} : {...a, statutManuel: st && st!==a.statutLabo ? st : null};
    setAnalyses(prev=>prev.map(x=>x.id===a.id?maj:x)); saveAnalyse(maj);
  };
  const enregistrerSeuilsAna = (ch) => { const r={...seuilsAna, ...ch, id:"seuils"}; setReglagesAnalyses(prev=>[...prev.filter(x=>x.id!=="seuils"), r]); fbSave("reglagesAnalyses","seuils",r); };
  // Notes du vin actuellement dans le fût
  const estNoteVinActuel = (d) => !!campagneDeNote(d)?.actuelle;
  const notesForFut = (futId) => campagnesDuFut(futId).find(c=>c.actuelle)?.notes || [];
  const notesAnciensVinsForFut = (futId) => campagnesDuFut(futId).filter(c=>!c.actuelle).flatMap(c=>c.notes);
  // Description du vin au moment de la note (enregistrée avec chaque nouvelle note)
  const snapshotVin = (t) => t ? {cycleVin:t.cycleVin||0, vinDenomination:t.denomination||"", vinMillesime:t.millesime||"", vinAppellation:t.appellation||""} : {cycleVin:0};
  const deduireVinNote = (d) => { const c = campagneDeNote(d); return {lbl:c?.nom||"Vin non identifié", dest:c?.sortie?`→ ${c.sortie}${c.fin?` le ${fmt(c.fin)}`:""}`:"", origine:c?.source||"", manuel:false}; };
  // Nommer le vin d'une campagne (enregistré sur le fût)
  const nommerVinCampagne = (futId, camp) => {
    const n = window.prompt("Nom du vin de cette campagne (ex. Les Goesses PN Grand Cru 2025) :", camp.identifie?camp.nom:"");
    if(n===null) return;
    setTonneaux(prev=>prev.map(t=>{
      if(t.id!==futId) return t;
      const maj = avecNomVin(t, camp, n.trim(), ancreCampagne(camp));
      saveTonneau(maj); return maj;
    }));
  };
  // ======================= IMPORT EXCEL DE TRAÇABILITÉ DES FÛTS =======================
  // Colonnes attendues : N° FUT | DENOMINATION | MARQUE | ANNEE | GRAIN | CHAUFFE.
  // Les lignes « titre » (sans n° de fût) découpent le fichier en sections. Les sections « non utilisés »
  // et « autres années » servent seulement aux critères des fûts (pas au nom du vin).
  // Période d'un vin de la vendange Y : de l'entonnage (septembre Y) au vidage (au plus tard août Y+1)
  const lireXlsxPremiereFeuille = async (file) => {
    const JSZip = (await import("jszip")).default;
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const xml = async (p) => { const f = zip.file(p); return f ? new DOMParser().parseFromString(await f.async("string"), "application/xml") : null; };
    const ss = await xml("xl/sharedStrings.xml");
    const shared = ss ? [...ss.getElementsByTagName("si")].map(si=>[...si.getElementsByTagName("t")].map(t=>t.textContent).join("")) : [];
    const wbx = await xml("xl/workbook.xml"), rels = await xml("xl/_rels/workbook.xml.rels");
    const rid = wbx.getElementsByTagName("sheet")[0].getAttribute("r:id");
    const target = [...rels.getElementsByTagName("Relationship")].find(r=>r.getAttribute("Id")===rid).getAttribute("Target");
    const sh = await xml("xl/"+target.replace(/^\/?xl\//,""));
    const colIdx = (ref) => { const l=ref.replace(/[0-9]/g,""); let n=0; for(const ch of l) n=n*26+(ch.charCodeAt(0)-64); return n-1; };
    return [...sh.getElementsByTagName("row")].map(row=>{
      const out = [];
      [...row.getElementsByTagName("c")].forEach(c=>{
        const t = c.getAttribute("t"); const v = c.getElementsByTagName("v")[0]?.textContent;
        let val = null;
        if(t==="s") val = shared[parseInt(v)];
        else if(t==="inlineStr") val = [...c.getElementsByTagName("t")].map(x=>x.textContent).join("");
        else if(v!=null) val = (t==="str"||t==="b") ? v : (/^-?\d+$/.test(v) ? v : String(Math.round(parseFloat(v)*100)/100));
        out[colIdx(c.getAttribute("r"))] = val;
      });
      return out;
    });
  };
  const cleFut = (id) => { let k = String(id||"").trim().toUpperCase().replace(/\s+/g,"").replace(/-/g,".").replace(/\+$/,""); if(/^\d+\.\d$/.test(k)) k+="0"; return k; };
  // Harmonisation légère des saisies (majuscules, fautes de frappe évidentes)
  const CORR_TONNELIER = {"FF":"Francois Frère","FRANCOIS FRERE":"Francois Frère","SAINT MARTIN":"Saint Martin","SEGUIN MOREAU":"Seguin Moreau","SM":"Seguin Moreau","DAMY":"Damy","CAVINS":"Cavin","TOUTANT.R":"Toutant R","TOUTANT R":"Toutant R"};
  const CORR_GRAIN = {"VOSGE":"Vosges","AHPHRODITE":"Aphrodite"};
  const normTonnelier = (v) => { if(!v) return ""; const k=String(v).trim(); return CORR_TONNELIER[k.toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"")] || k; };
  // Note du fichier : "3.5", "3,5", "3,5/4,5" (moyenne) ; 0 ou vide = pas de note
  const lireNoteFichier = (v) => {
    if(v==null || v==="") return null;
    const nums = String(v).replace(/,/g,".").match(/\d+(\.\d+)?/g); if(!nums) return null;
    const m = nums.map(parseFloat).filter(x=>x>0 && x<=5); if(!m.length) return null;
    return Math.round(m.reduce((a,b)=>a+b,0)/m.length*100)/100;
  };
  const normGrain = (v) => { if(!v) return ""; const k=String(v).trim().replace(/Oirigine/i,"Origine"); return CORR_GRAIN[k.toUpperCase()] || k; };
  const analyserImportTracabilite = async (file, annee) => {
    const rows = await lireXlsxPremiereFeuille(file);
    const hi = rows.findIndex(r=>r && r.some(v=>/N°\s*F[UÛ]T/i.test(String(v||""))));
    if(hi<0) throw new Error("Colonne « N° FUT » introuvable dans la première feuille.");
    const head = rows[hi].map(h=>String(h||"").trim().toUpperCase());
    const col = (re) => head.findIndex(h=>re.test(h));
    const C = {id:col(/F[UÛ]T/), den:col(/D[EÉ]NOMINATION|CUV[EÉ]E/), marque:col(/MARQUE|TONNELIER/), annee:col(/^ANN[EÉ]E/), grain:col(/GRAIN/), chauffe:col(/CHAUFFE/), note:col(/NOTE/)};
    let section = "", sectionNomme = true;
    const lignes = [];
    rows.slice(hi+1).forEach((r,i)=>{
      if(!r || !r.some(v=>v!=null && String(v).trim()!=="")) return;
      const id = r[C.id]!=null ? String(r[C.id]).trim() : "";
      const den = C.den>=0 && r[C.den]!=null ? String(r[C.den]).trim() : "";
      if(!id){ if(den){ section = den; sectionNomme = !/NON UTILIS|AUTRES ANN/i.test(den); } return; }
      lignes.push({ligne:hi+2+i, id, cle:cleFut(id), den: sectionNomme?den:"", denBrute:den, section,
        tonnelier:normTonnelier(C.marque>=0?r[C.marque]:""), anneeFut:C.annee>=0&&r[C.annee]?String(r[C.annee]).trim():"",
        grain:normGrain(C.grain>=0?r[C.grain]:""), chauffe:C.chauffe>=0&&r[C.chauffe]?String(r[C.chauffe]).trim():"",
        note: C.note>=0 ? lireNoteFichier(r[C.note]) : null, noteBrute: C.note>=0 && r[C.note]!=null ? String(r[C.note]) : ""});
    });
    // Un même fût peut apparaître dans plusieurs sections : on fusionne (cuvée de la section « année », critères non vides)
    const parCle = new Map();
    lignes.forEach(l=>{
      const p = parCle.get(l.cle);
      if(!p){ parCle.set(l.cle, {...l, sections:[l.section||"(début du fichier)"]}); return; }
      p.sections.push(l.section||"(début du fichier)");
      ["den","tonnelier","anneeFut","grain","chauffe","note","noteBrute"].forEach(k=>{ if(!p[k] && l[k]) p[k]=l[k]; });
    });
    const Y = String(annee);
    const { du:wDu, au:wAu } = periodeVendange(Y);
    const resultat = [...parCle.values()].map(l=>{
      const t = tonneaux.find(x=>cleFut(x.id)===l.cle);
      if(!t) return {...l, trouve:false};
      // Campagne du fût pour la vendange Y (septembre Y → août Y+1) : celle qui a le plus de notes sur cette période
      const camps = campagnesDuFut(t.id).filter(c=>(c.debut==null || c.debut<=wAu) && (c.fin==null || c.fin>=wDu));
      const notesY = (c)=>c.notes.filter(n=>{ const d=String(n.date||"").slice(0,10); return d>=wDu && d<=wAu; }).length;
      const camp = [...camps].sort((a,b)=>notesY(b)-notesY(a) || (b.debut||"").localeCompare(a.debut||""))[0]
        || {cle:`import_${Y}`, debut:null, fin:null, notes:[], nom:"", identifie:false, source:"", mill:""};
      // Nom déjà équivalent (ex. « RATAFIA 2023 » dans l'application pour « RATAFIA » dans le fichier) : on garde celui de l'application
      const nrm = (x)=>String(x||"").toUpperCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^A-Z0-9]/g,"");
      // (seulement si ce nom ne vient pas déjà d'un fichier de traçabilité d'une autre vendange)
      const nomDautreVendange = String(camp?.source||"").startsWith("fichier") && String(camp?.mill||"")!==Y;
      const equivalent = !!(camp && camp.identifie && !nomDautreVendange && l.den && (nrm(camp.nom).includes(nrm(l.den)) || nrm(l.den).includes(nrm(camp.nom))));
      return {...l, trouve:true, futId:t.id, t, camp, equivalent, nbNotesY: camp?notesY(camp):0};
    });
    return {resultat, annee:Y, nbLignes:lignes.length, colNote: C.note>=0 ? String(rows[hi][C.note]||"").trim() : ""};
  };
  const appliquerImportTracabilite = (analyse, opts) => {
    let nbFuts=0, nbNoms=0, nbCrit=0;
    const maj = {};
    analyse.resultat.filter(r=>r.trouve).forEach(r=>{
      const t = {...(maj[r.futId]||tonneaux.find(x=>x.id===r.futId))};
      let change = false;
      [["tonnelier","tonnelier"],["grain","grain"],["chauffe","chauffe"],["anneeFut","anneeFut"]].forEach(([k,kt])=>{
        if(r[k] && (opts.remplacer ? t[kt]!==r[k] : !t[kt])){ t[kt]=r[k]; change=true; nbCrit++; }
      });
      const Y = analyse.annee, {du:wDu, au:wAu} = periodeVendange(Y);
      const existant = (t.vinsNommes||[]).find(v=>String(v.millesime)===String(Y));
      const dejaNomme = existant?.nom || "";
      const nomFinal = r.equivalent ? r.camp.nom : r.den;
      if(opts.nommer && r.den && r.camp && (opts.remplacer || !dejaNomme) && dejaNomme!==nomFinal){
        const dNotes = r.camp.notes.map(n=>String(n.date||"").slice(0,10)).filter(d=>d>=wDu && d<=wAu).sort();
        const ancre = dNotes[0] || (`${Y}-11-15`>=wDu && `${Y}-11-15`<=wAu ? `${Y}-11-15` : wDu);
        t.vinsNommes = [...(t.vinsNommes||[]).filter(v=>String(v.millesime)!==String(Y)), {date:ancre, nom:nomFinal, millesime:parseInt(Y), source:"import"}];
        change=true; nbNoms++;
      }
      if(change){ maj[r.futId]=t; }
    });
    const liste = Object.values(maj); nbFuts = liste.length;
    // Notes de dégustation de la colonne « note » du fichier (une par fût, id fixe : un nouvel import remplace l'ancien)
    const nouvellesNotes = (opts.notes && analyse.colNote) ? analyse.resultat.filter(r=>r.trouve && r.note!=null).map(r=>({
      id:`imp_${analyse.annee}_${r.cle}`, futId:r.futId, session:opts.sessionNotes, date:opts.dateNotes,
      degustateur:"Fichier traçabilité", noteG:r.note, boise:null, longueur:null,
      commentaire:`Note du fichier de traçabilité ${analyse.annee}${r.noteBrute&&String(r.noteBrute)!==String(r.note)?` (« ${r.noteBrute} »)`:""}`,
      vinDenomination:r.den||"", vinMillesime:String(analyse.annee), source:"import", timestamp:new Date().toISOString(),
    })) : [];
    if(!nbFuts && !nouvellesNotes.length) return alert("Rien à mettre à jour : tout est déjà renseigné.");
    if(nbFuts){ setTonneaux(prev=>prev.map(t=>maj[t.id]||t)); liste.forEach(t=>saveTonneau(t)); }
    if(nouvellesNotes.length){
      const ids = new Set(nouvellesNotes.map(n=>n.id));
      setDegustations(prev=>[...prev.filter(d=>!ids.has(d.id)), ...nouvellesNotes]);
      nouvellesNotes.forEach(n=>saveDegustation(n));
    }
    alert(`${nbFuts} fût(s) mis à jour : ${nbNoms} nom(s) de vin, ${nbCrit} critère(s) (tonnelier, année, grain, chauffe)${nouvellesNotes.length?` · ${nouvellesNotes.length} note(s) de dégustation importée(s) (session « ${opts.sessionNotes} »)`:""}.`);
    setImportTrac(null);
  };

  const avgNoteG = (futId) => { const ns=notesForFut(futId).map(d=>d.noteG).filter(Boolean); return avg(ns); };
  const avgBoise = (futId) => { const ns=notesForFut(futId).map(d=>d.boise).filter(Boolean); return avg(ns); };
  const avgLong  = (futId) => { const ns=notesForFut(futId).map(d=>d.longueur).filter(Boolean); return avg(ns); };
  const sessions = (futId) => [...new Set(notesForFut(futId).map(d=>d.session))];

  // Submit ajout/modif fût
  const submitFut = () => {
    if(!futForm.id.trim())     return alert("Le N° de fût est requis.");
    if(!futForm.volume || isNaN(+futForm.volume)) return alert("Le volume doit être un nombre.");
    if(!editingFut && tonneaux.find(t=>t.id===futForm.id.trim())) return alert(`Le fût "${futForm.id}" existe déjà.`);
    const vol = +futForm.volume;
    const contenu = futForm.contenuActuel!==""?Math.min(vol,+futForm.contenuActuel):0;
    // On part de la fiche existante pour ne rien perdre (noms des vins importés, historique, cépage…)
    let fut = { ...(editingFut||{}), id:futForm.id.trim(), appellation:futForm.appellation, denomination:futForm.denomination.trim(),
      millesime:futForm.millesime?+futForm.millesime:null, volume:vol, tonnelier:futForm.tonnelier,
      grain:futForm.grain, chauffe:futForm.chauffe, anneeFut:String(futForm.anneeFut||"").trim(),
      modele:String(futForm.modele||"").trim(), origine:String(futForm.origine||"").trim(), certif:futForm.certif,
      statut:futForm.statut, contenuActuel:contenu, volumeRI:parseFloat(futForm.volumeRI)||0, marc:futForm.marc||"", commentaire:futForm.commentaire||"" };
    // Si le statut choisi est "vide" (ou si le volume tombe à 0), le fût repart vierge :
    // seules les caractéristiques physiques (numéro, volume, tonnelier, grain, chauffe) sont conservées.
    if(fut.statut==="vide" || estVide(contenu)) fut = viderFut(fut);
    if(editingFut) {
      if(editingFut.id !== fut.id) {
        // ID changed - remove old, add new
        setTonneaux(prev=>[...prev.filter(t=>t.id!==editingFut.id), fut]);
        fbDelete("tonneaux", editingFut.id);
      } else {
        setTonneaux(prev=>prev.map(t=>t.id===editingFut.id?fut:t));
      }
    } else {
      setTonneaux(prev=>[...prev, fut]);
    }
    saveTonneau(fut);
    setShowFutForm(false); setEditingFut(null); setFutForm(EMPTY_FUT);
  };

  // Supprimer un fût
  const deleteFut = (id) => {
    if(!window.confirm(`Supprimer le fût "${id}" ? Cette action est irréversible.`)) return;
    setTonneaux(prev=>prev.filter(t=>t.id!==id));
    setDegustations(prev=>prev.filter(d=>d.futId!==id));
    deleteTonneauFb(id);
    if(selectedFut===id){ setSelectedFut(null); setView("tonneaux"); }
    setShowFutForm(false); setEditingFut(null);
  };

  // Ouvrir formulaire en mode édition
  const openEditFut = (t) => {
    setFutForm({ id:t.id, appellation:t.appellation||"vins_clairs", denomination:t.denomination,
      millesime:t.millesime||"", volume:t.volume, tonnelier:t.tonnelier||"",
      grain:t.grain||"", chauffe:t.chauffe||"", anneeFut:t.anneeFut||"", modele:t.modele||"", origine:t.origine||"", certif:t.certif||"BIO",
      statut:t.statut||"actif", contenuActuel:t.contenuActuel, volumeRI:t.volumeRI||"", marc:t.marc||"", commentaire:t.commentaire||"" });
    setEditingFut(t);
    setShowFutForm(true);
  };

  // Submit mouvement
  // Annuler un mouvement et restaurer les volumes
  // -- CALCULS TIRAGE ------------------------------------------------------
  const calcVolLevain = (f) => {
    return (parseFloat(f.levainEau)||0) + (parseFloat(f.levainVin)||0) + (parseFloat(f.levainLevure)||0);
  };
  const calcVolBouteilles = (f) => {
    const volFormat1 = f.typeProduit==="ratafia" ? 0.5 : 0.75; // Ratafia : bouteilles 50cl (pas 75cl)
    return ((parseFloat(f.qte75)||0)*volFormat1) + ((parseFloat(f.qteMagnum)||0)*1.5) + ((parseFloat(f.qteJeroboam)||0)*3.0);
  };
  const calcTotalAssemble = (f) => {
    return (parseFloat(f.volumeTotal)||0) + calcVolLevain(f);
  };

  // -- TIRAGE ---------------------------------------------------------------
  const openEditTirage = (t) => {
    setTirageForm({
      date:t.date||"", operateur:t.operateur||"", typeProduit:t.typeProduit||"champagne", cuvee:t.cuvee||"",
      millesime:t.millesime||"", cuveSourceId:t.cuveSourceId||"", futsSources:t.futsSources||[], futsSourcesVolumes:t.futsSourcesVolumes||{},
      volumeTotal:t.volumeTotal||"", levainEau:t.levainEau||"",
      levainVin:t.levainVin||"", levainLevure:t.levainLevure||"",
      levainLevureNom:t.levainLevureNom||"", levainLot:t.levainLot||"",
      produitsOeno:Array.isArray(t.produitsOeno)?t.produitsOeno:[],
      qte75:t.qte75||"", lot75:t.lot75||"",
      qteMagnum:t.qteMagnum||"", lotMagnum:t.lotMagnum||"",
      qteJeroboam:t.qteJeroboam||"", lotJeroboam:t.lotJeroboam||"",
      notes:t.notes||"",
      cuveDestMode:t.cuveDestMode||"existante",
      cuveDestId:t.cuveDestId||"",
      nouvelleCuveId:t.nouvelleCuveId||"",
      nouvelleCuveVolume:t.nouvelleCuveVolume||"",
      isBio:t.isBio||false,
      isBioManuel:t.isBioManuel||false,
    });
    setEditingTirage(t); setShowTirageForm(true);
  };

  // Statut BIO effectif d'un tirage : la case cochée fait foi dès qu'on l'a modifiée à la main ;
  // sinon (ancien comportement) BIO si la case est cochée ou si la cuve source est BIO.
  const bioEffectifTirage = (f) => f.isBioManuel ? !!f.isBio : !!(f.isBio || cuvesCuverie.find(c=>c.id===f.cuveSourceId)?.isBio);
  // Statut BIO effectif d'un assemblage : même principe (case manuelle prioritaire, sinon case OU toutes sources BIO).
  const bioEffectifAssemblage = (f) => {
    if(f.isBioManuel) return !!f.isBio;
    const srcs = (f.sources||[]).filter(s=>s.id&&s.volume);
    return !!(f.isBio || (srcs.length>0 && srcs.every(s=>s.type==="cuve" ? cuvesCuverie.find(c=>c.id===s.id)?.isBio : tonneaux.find(t=>t.id===s.id)?.certif==="BIO")));
  };
  const submitTirage = () => {
    if(!tirageForm.cuvee.trim()) return alert("La cuvee est requise.");
    if(!tirageForm.date) return alert("La date est requise.");
    if(!tirageForm.operateur) return alert("L'operateur est requis.");
    const updated = {
      id: editingTirage ? editingTirage.id : `tirage_${Date.now()}`,
      ...tirageForm,
      isBio: bioEffectifTirage(tirageForm),
      produitsOeno: (tirageForm.produitsOeno||[]).filter(p=>(p.nom||"").trim()).map(p=>({nom:p.nom.trim(),lot:(p.lot||"").trim(),quantite:p.quantite||"",unite:p.unite||"g"})),
      volLevain: calcVolLevain(tirageForm),
      volBouteilles: calcVolBouteilles(tirageForm),
      volAssemble: calcTotalAssemble(tirageForm),
      timestamp: editingTirage ? editingTirage.timestamp : new Date().toISOString(),
    };
    if(editingTirage) {
      setTirages(prev=>prev.map(t=>t.id===editingTirage.id ? updated : t));
      // Update isBio in stock bouteilles
      const isBioActuel = bioEffectifTirage(tirageForm);
      setStockBouteilles(prev=>prev.map(lot=>{
        if(lot.tirageId===editingTirage.id) {
          const updatedLot = {...lot, isBio:isBioActuel};
          fbSave("stockBouteilles", lot.id, updatedLot);
          return updatedLot;
        }
        return lot;
      }));
    } else {
      setTirages(prev=>[updated, ...prev]);
      const volAssemble = calcTotalAssemble(tirageForm);
      let updatedTonneaux = [...tonneaux];
      if(tirageForm.futsSources.length > 0) {
        updatedTonneaux = updatedTonneaux.map(t=>{
          if(tirageForm.futsSources.includes(t.id)) {
            const volPris = parseFloat(tirageForm.futsSourcesVolumes[t.id])||t.contenuActuel||0;
            const reste = Math.max(0,(t.contenuActuel||0)-volPris);
            return estVide(reste) ? viderFut(t) : {...t, contenuActuel:reste};
          }
          return t;
        });
      }
      // Deduire le volume pris dans la cuve source (cuverie) selectionnee pour le tirage
      if(tirageForm.cuveSourceId) {
        const volPrisSourceHL = (parseFloat(tirageForm.volumeTotal)||0)/100;
        setCuvesCuverie(prev=>prev.map(c=>{
          if(c.id===tirageForm.cuveSourceId) {
            const updatedC = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-volPrisSourceHL);
            fbSave("cuvesCuverie", c.id, updatedC);
            return updatedC;
          }
          return c;
        }));
      }
      if(tirageForm.cuveDestMode==="existante" && tirageForm.cuveDestId) {
        const volAssembleHL = volAssemble/100;
        setCuvesCuverie(prev=>prev.map(c=>{
          if(c.id===tirageForm.cuveDestId) {
            const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+volAssembleHL)*100)/100)};
            fbSave("cuvesCuverie", c.id, updated);
            return updated;
          }
          return c;
        }));
      } else if(tirageForm.cuveDestMode==="nouvelle" && tirageForm.nouvelleCuveId.trim()) {
        updatedTonneaux = [...updatedTonneaux, {
          id:tirageForm.nouvelleCuveId.trim(),
          appellation:"vins_clairs_"+(tirageForm.millesime||new Date().getFullYear()),
          denomination:tirageForm.cuvee||"Cuve tirage",
          millesime:tirageForm.millesime?+tirageForm.millesime:null,
          volume:parseFloat(tirageForm.nouvelleCuveVolume)||Math.ceil(volAssemble*1.1),
          tonnelier:"",grain:"",chauffe:"",certif:bioEffectifTirage(tirageForm)?"BIO":"",statut:"actif",
          contenuActuel:volAssemble, marc:"",
          commentaire:`Cuve creee lors du tirage du ${tirageForm.date} - ${tirageForm.cuvee}`,
        }];
      }
      setTonneaux(updatedTonneaux);
      updatedTonneaux.forEach(t => saveTonneau(t));
    }
    saveTirage(updated);
    // Creer/mettre a jour les lots dans stockBouteilles
    if(editingTirage) {
      // Mise a jour des lots existants (date, cuvee, millesime, quantites)
      // + creation du lot si un format a ete ajoute apres coup (ex. Magnums ajoutes lors d'une modification)
      const fmtLabels = {"75cl":"Bouteille 75cl","Magnum":"Magnum 1.5L","Jeroboam":"Jeroboam 3L"};
      const fmts = [{fmt:"75cl",qk:"qte75",lk:"lot75"},{fmt:"Magnum",qk:"qteMagnum",lk:"lotMagnum"},{fmt:"Jeroboam",qk:"qteJeroboam",lk:"lotJeroboam"}];
      fmts.forEach(({fmt,qk,lk})=>{
        const lotId = updated.id+"_"+fmt;
        const existingLot = stockBouteilles.find(l=>l.id===lotId);
        const newQte = parseInt(tirageForm[qk])||0;
        if(existingLot) {
          const diff = newQte - (existingLot.qteInitiale||0);
          const updatedLot = {
            ...existingLot,
            isBio: bioEffectifTirage(tirageForm),
            cuvee: tirageForm.cuvee,
            millesime: tirageForm.millesime||"",
            dateTirage: tirageForm.date,
            qteInitiale: newQte,
            qteActuelle: Math.max(0, (existingLot.qteActuelle||0) + diff),
          };
          setStockBouteilles(prev=>prev.map(x=>x.id===lotId?updatedLot:x));
          fbSave("stockBouteilles", lotId, updatedLot);
        } else if(newQte>0) {
          // Format ajoute apres coup (n'existait pas a la creation du tirage) : on cree le lot
          const newLot = {
            id: lotId,
            tirageId: updated.id,
            typeProduit: tirageForm.typeProduit||"champagne",
            isBio: bioEffectifTirage(tirageForm),
            cuvee: tirageForm.cuvee,
            millesime: tirageForm.millesime||"",
            dateTirage: tirageForm.date,
            format: (fmt==="75cl" && tirageForm.typeProduit==="ratafia") ? "50cl" : fmt,
            formatLabel: tirageForm.typeProduit==="ratafia"&&fmt==="75cl" ? "Bouteille 50cl" : fmtLabels[fmt],
            lot: tirageForm[lk]||lotId,
            qteInitiale: newQte,
            qteActuelle: newQte,
            statut: ["coteaux_blanc","coteaux_rouge","ratafia"].includes(tirageForm.typeProduit) ? "En vieillissement" : "Sur latte / Sur pointe",
            lieu: "Domaine",
            mouvements: [],
            timestamp: new Date().toISOString(),
          };
          setStockBouteilles(prev=>[newLot,...prev]);
          fbSave("stockBouteilles", lotId, newLot);
        }
      });
    }
    if(!editingTirage) {
      const ts = Date.now();
      const lots = [
        {fmt:"75cl",   qte:parseInt(tirageForm.qte75)||0,       lot:tirageForm.lot75||updated.id+"_75"},
        {fmt:"Magnum", qte:parseInt(tirageForm.qteMagnum)||0,   lot:tirageForm.lotMagnum||updated.id+"_mag"},
        {fmt:"Jeroboam",qte:parseInt(tirageForm.qteJeroboam)||0,lot:tirageForm.lotJeroboam||updated.id+"_jer"},
      ].filter(l=>l.qte>0);
      lots.forEach((l,i)=>{
        const lot = {
          id: updated.id+"_"+l.fmt,
          tirageId: updated.id,
          typeProduit: tirageForm.typeProduit||"champagne",
          isBio: bioEffectifTirage(tirageForm),
          cuvee: tirageForm.cuvee,
          millesime: tirageForm.millesime||"",
          dateTirage: tirageForm.date,
          format: (l.fmt==="75cl" && tirageForm.typeProduit==="ratafia") ? "50cl" : l.fmt,
          lot: l.lot,
          qteInitiale: l.qte,
          qteActuelle: l.qte,
          statut: ["coteaux_blanc","coteaux_rouge","ratafia"].includes(tirageForm.typeProduit) ? "En vieillissement" : "Sur latte / Sur pointe",
          lieu: "Domaine",
          mouvements: [],
          timestamp: new Date().toISOString(),
        };
        setStockBouteilles(prev=>[lot,...prev.filter(x=>x.id!==lot.id)]);
        fbSave("stockBouteilles", lot.id, lot);
      });
    }
    setTirageForm(TIRAGE_EMPTY); setEditingTirage(null); setShowTirageForm(false);
  };

  // -- CAMPAGNE -------------------------------------------------------------
  const submitCampagne = () => {
    if(!campForm.annee) return alert("L'annee est requise.");
    if(!campForm.denomination.trim()) return alert("La denomination est requise.");
    const newC = { id:`camp_${Date.now()}`, futId:campFutId, annee:campForm.annee,
      denomination:campForm.denomination.trim(), millesime:campForm.millesime, notes:campForm.notes };
    setCampagnes(prev=>[...prev.filter(c=>!(c.futId===campFutId && c.annee===campForm.annee)), newC]);
    saveCampagne(newC);
    setShowCampForm(false); setCampFutId(null); setCampForm({annee:"",denomination:"",millesime:"",notes:""});
  };
  const deleteCampagne = (id) => {
    if(!window.confirm("Supprimer cette campagne ?")) return;
    setCampagnes(prev=>prev.filter(c=>c.id!==id)); deleteCampagneFb(id);
  };

  // -- VENDANGE -------------------------------------------------------------
  const submitParcelle = () => {
    if(!parcelleForm.nom.trim()) return alert("Le nom de la parcelle est requis.");
    const p = { id:editingParcelle?editingParcelle.id:`parc_${Date.now()}`, ...parcelleForm };
    if(editingParcelle) {
      setParcelles(prev=>prev.map(x=>x.id===editingParcelle.id?p:x));
    } else {
      setParcelles(prev=>[...prev,p]);
    }
    saveParcelle(p);
    setParcelleForm({nom:"",cepage:"",certification:"BIO",surface:"",commune:"",observations:""});
    setEditingParcelle(null); setShowParcelleForm(false);
  };

  const addProduitVendange = () => {
    if(!produitVendangeForm.nom.trim()) return;
    setVendangeForm(f=>({...f, produitsAjoutes:[...f.produitsAjoutes,{...produitVendangeForm,id:`prod_${Date.now()}`}]}));
    setProduitVendangeForm({nom:"",dose:"",lot:"",date:""}); setShowProduitVendange(false);
  };

  const openEditVendange = (v) => {
    setVendangeForm({...VENDANGE_EMPTY,...v});
    setEditingVendange(v); setShowVendangeForm(true);
  };

  const cloturerMvtCampagne = (annee) => {
    if(!window.confirm(`Cloturer la campagne ${annee} ? Les mouvements ne pourront plus etre modifies.`)) return;
    setMouvementsClotures(prev=>[...new Set([...prev, String(annee)])]);
    fbSave("mouvementsClotures", String(annee), {annee: String(annee), closedAt: new Date().toISOString()});
  };
  const rouvrirMvtCampagne = (annee) => {
    if(!window.confirm(`Rouvrir la campagne ${annee} ?`)) return;
    setMouvementsClotures(prev=>prev.filter(a=>a!==String(annee)));
    fbDelete("mouvementsClotures", String(annee));
  };
  const isMvtCampagneClosed = (annee) => mouvementsClotures.includes(String(annee));

  const exportMouvementsCSV = (annee) => {
    const mvts = [...mouvements].sort((a,b)=>new Date(b.date)-new Date(a.date)).filter(m=>m.date?.slice(0,4)===annee);
    const headers = ["Date","Type","Fut source","Fut destination","Volume","Operateur","Notes"];
    const rows = mvts.map(m=>[
      m.date||"", typeLabel(m.type),
      (m.futSource||[]).join(", ")||"",
      m.futDest||"",
      m.type==="entonnage"?(m.entonnageFuts||[]).reduce((s,ef)=>s+(parseFloat(ef.volume)||0),0).toFixed(2)+" HL":(m.volume?m.volume+"L":""),
      m.operateur||"", m.notes||""
    ]);
    const csv = [headers,...rows].map(r=>r.map(c=>'"'+String(c).replace(/"/g,'""')+'"').join(";")).join("\n");
    const blob = new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8;"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href=url; a.download=`mouvements_${annee}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const exportMouvementsPDF = (annee) => {
    const mvts = [...mouvements].sort((a,b)=>new Date(b.date)-new Date(a.date)).filter(m=>m.date?.slice(0,4)===annee);
    const rows = mvts.map(m=>`<tr>
      <td>${m.date||"-"}</td>
      <td><span style="background:#e8f0e8;color:#2d6a00;border-radius:3px;padding:1px 5px;font-size:10px">${typeLabel(m.type)}</span></td>
      <td style="color:#b8860b">${(m.futSource||[]).join(", ")||"-"}</td>
      <td style="color:#185FA5">${m.futDest||"-"}</td>
      <td style="font-family:monospace;font-weight:500">${m.type==="entonnage"?(m.entonnageFuts||[]).reduce((s,ef)=>s+(parseFloat(ef.volume)||0),0).toFixed(2)+" HL":(m.volume?m.volume+"L":"-")}</td>
      <td>${m.operateur||"-"}</td>
      <td style="font-style:italic;color:#6a5838;font-size:10px">${m.notes||""}</td>
    </tr>`).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    table{width:100%;border-collapse:collapse;font-size:10px}th{background:#f5e8cc;color:#7a5200;padding:5px;text-align:left;border:0.5px solid #d4c4a0}
    td{padding:4px 5px;border:0.5px solid #ede5d4}tr:nth-child(even){background:#fffdf7}</style></head>
    <body><h1>Champagne Nowack — Mouvements ${annee}</h1>
    <p style="color:#9a8870;font-size:12px">${mvts.length} mouvement(s) — Campagne ${annee}</p>
    <table><thead><tr><th>Date</th><th>Type</th><th>Source</th><th>Destination</th><th>Volume</th><th>Operateur</th><th>Notes</th></tr></thead>
    <tbody>${rows}</tbody></table></body></html>`;
    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
  };

  const exportStockCSV = () => {
    const now = new Date();
    const lots = stockBouteilles.map(l=>({...l, mois:l.dateTirage?Math.floor((now-new Date(l.dateTirage))/(1000*60*60*24*30.5)):0}));
    const headers = ["Cuvee","BIO","Millesime","N° Lot","Format","Date tirage","Age (mois)","Statut","Lieu","Qte actuelle"];
    const rows = lots.sort((a,b)=>new Date(a.dateTirage)-new Date(b.dateTirage)).map(l=>[
      l.cuvee||"", l.isBio?"OUI":"NON", l.millesime||"", l.lot||"",
      l.format||"75cl", fmt(l.dateTirage)||"", l.mois,
      l.statut||"", l.lieu||"", l.qteActuelle||0
    ]);
    const csv = [headers,...rows].map(r=>r.map(c=>'"'+String(c).replace(/"/g,'""')+'"').join(";")).join("\n");
    const blob = new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8;"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href=url; a.download="stock_bouteilles.csv"; a.click();
    URL.revokeObjectURL(url);
  };

  const exportStockPDF = () => {
    const now = new Date();
    const lots = [...stockBouteilles].sort((a,b)=>new Date(a.dateTirage)-new Date(b.dateTirage))
      .map(l=>({...l, mois:l.dateTirage?Math.floor((now-new Date(l.dateTirage))/(1000*60*60*24*30.5)):0}));
    const total = lots.reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
    const rows = lots.map(l=>`<tr>
      <td><strong>${l.cuvee||"-"}</strong>${l.isBio?' <span style="background:#2d6a00;color:#fff;border-radius:3px;padding:1px 4px;font-size:9px">🌿</span>':""}</td>
      <td>${l.millesime||"-"}</td>
      <td style="font-family:monospace">${l.lot||"-"}</td>
      <td>${l.format||"75cl"}</td>
      <td>${fmt(l.dateTirage)||"-"}</td>
      <td>${l.mois} mois</td>
      <td>${l.statut||"-"}</td>
      <td>${l.lieu||"-"}</td>
      <td style="font-weight:bold;text-align:right">${l.qteActuelle||0}</td>
    </tr>`).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}
    h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    p{color:#9a8870;font-size:12px}
    table{width:100%;border-collapse:collapse;font-size:10px}
    th{background:#f5e8cc;color:#7a5200;padding:5px;text-align:left;border:0.5px solid #d4c4a0}
    td{padding:4px 5px;border:0.5px solid #ede5d4}
    tr:nth-child(even){background:#fffdf7}
    </style></head>
    <body>
    <h1>Champagne Nowack — Stock Bouteilles</h1>
    <p>${lots.length} lots — Total : ${total.toLocaleString("fr-FR")} bouteilles — Date : ${new Date().toLocaleDateString("fr-FR")}</p>
    <table><thead><tr>
      <th>Cuvee</th><th>Millesime</th><th>N° Lot</th><th>Format</th>
      <th>Date tirage</th><th>Age</th><th>Statut</th><th>Lieu</th><th>Qte</th>
    </tr></thead>
    <tbody>${rows}</tbody></table>
    </body></html>`;
    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
  };

  const exportTonneauxCSV = () => {
    const headers = ["ID","Appellation","Denomination","Millesime","Volume (L)","Contenu (L)","Volume RI (L)","Tirable (L)","Marc","Tonnelier","Annee fut","Grain","Chauffe","Modele","Origine","Certif","Statut","Note moyenne fut","Nb campagnes notees"];
    const rows = [...tonneaux].sort((a,b)=>{
      const appA = getApc(a.appellation).label||a.appellation||"";
      const appB = getApc(b.appellation).label||b.appellation||"";
      if(appA!==appB) return appA.localeCompare(appB);
      return (a.denomination||"").localeCompare(b.denomination||"");
    }).map(t=>[t.id,getApc(t.appellation).label||t.appellation||"",t.denomination||"",t.millesime||"",t.volume||0,t.contenuActuel||0,(t.appellation==="ri"&&!(parseFloat(t.volumeRI)||0)?(t.contenuActuel||0):(parseFloat(t.volumeRI)||0)),Math.max(0,(t.contenuActuel||0)-(t.appellation==="ri"&&!(parseFloat(t.volumeRI)||0)?(t.contenuActuel||0):(parseFloat(t.volumeRI)||0))),t.marc||"",t.tonnelier||"",t.anneeFut||"",t.grain||"",t.chauffe||"",t.modele||"",t.origine||"",t.certif||"",t.statut||"",(noteMoyenneFut(t.id)?.moy??"")!==""?noteMoyenneFut(t.id).moy.toFixed(2).replace(".",","):"",noteMoyenneFut(t.id)?.nbCampagnes||""]);
    const csv = [headers,...rows].map(r=>r.map(c=>'"'+String(c).replace(/"/g,'""')+'"').join(";")).join("\n");
    const blob = new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8;"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href=url; a.download="tonneaux.csv"; a.click();
    URL.revokeObjectURL(url);
  };

  const exportTonneauxPDF = () => {
    const totalVin = tonneaux.filter(t=>t.statut!=="vide").reduce((s,t)=>s+(t.contenuActuel||0),0);
    const rows = [...tonneaux].sort((a,b)=>{
      const appA = getApc(a.appellation).label||a.appellation||"";
      const appB = getApc(b.appellation).label||b.appellation||"";
      if(appA!==appB) return appA.localeCompare(appB);
      const denA = a.denomination||"";
      const denB = b.denomination||"";
      return denA.localeCompare(denB);
    }).map(t=>{
      const noteG = avgNoteG(t.id);
      return `<tr>
        <td><strong>${t.id}</strong></td>
        <td>${getApc(t.appellation).label||t.appellation||"-"}</td>
        <td>${t.denomination||"-"}</td>
        <td>${t.millesime||"-"}</td>
        <td>${t.marc?t.marc:"-"}</td>
        <td>${t.volume||0} L</td>
        <td>${t.contenuActuel||0} L</td>
        <td>${t.appellation==="ri"&&!(parseFloat(t.volumeRI)||0)?(t.contenuActuel||0):(parseFloat(t.volumeRI)||0)} L</td>
        <td>${t.tonnelier||"-"}</td>
        <td>${t.grain||"-"}</td>
        <td>${t.chauffe||"-"}</td>
        <td>${t.certif||"-"}</td>
        <td>${noteG?noteG.toFixed(1)+"/5":"-"}</td>
      </tr>`;
    }).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}
    h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    p{color:#9a8870;font-size:12px}
    table{width:100%;border-collapse:collapse;font-size:10px}
    th{background:#f5e8cc;color:#7a5200;padding:5px;text-align:left;border:0.5px solid #d4c4a0}
    td{padding:4px 5px;border:0.5px solid #ede5d4}
    tr:nth-child(even){background:#fffdf7}
    </style></head>
    <body>
    <h1>Champagne Nowack — Inventaire Chai</h1>
    <p>${tonneaux.length} futs — Volume total : ${(totalVin/100).toFixed(2)} HL — Date : ${new Date().toLocaleDateString("fr-FR")}</p>
    <table><thead><tr>
      <th>ID</th><th>Appellation</th><th>Denomination</th><th>Millesime</th><th>Marc</th>
      <th>Capacite</th><th>Contenu</th><th>RI</th>
      <th>Tonnelier</th><th>Grain</th><th>Chauffe</th><th>Certif</th><th>Note deg.</th>
    </tr></thead>
    <tbody>${rows}</tbody></table>
    </body></html>`;
    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
  };

  const exportTraitementsPDF = (campagne, traits) => {
    const traitsTries = [...traits].sort((a,b)=>new Date(a.date)-new Date(b.date));
    const cuivreTotal = traitsTries.reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0);
    const mois = [["04","Avril"],["05","Mai"],["06","Juin"],["07","Juillet"],["08","Aout"]];
    const cuivreParMois = mois.map(([num,lbl])=>({lbl,val:traitsTries.filter(t=>t.date?.slice(5,7)===num).reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)})).filter(m=>m.val>0);
    const hasObs = traitsTries.some(t=>t.observations);
    const rows = traitsTries.map(t=>`<tr>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;font-family:monospace;color:#8B7355;font-weight:600">N°${t.numero||"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0">${fmt(t.date)}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0">${t.operateur||"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right">${t.surface||"-"} ha</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0">${(t.produits||[]).map(p=>`<div style="margin-bottom:2px"><span style="font-weight:600">${p.nom}</span>${p.dose?` — <span style="color:#7a5200">${doseProduitTxt(p)}</span>`:""}</div>`).join("")||"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right;font-weight:600;color:${parseFloat(t.cuivreTotal)>400?"#cc2222":parseFloat(t.cuivreTotal)>200?"#c47800":"#1a7a40"}">${t.cuivreTotal?t.cuivreTotal+" g":"-"}</td>
        ${hasObs?`<td style="padding:5px 6px;border:0.5px solid #e0e8f0;font-style:italic;color:#6a5838;font-size:10px">${t.observations||""}</td>`:""}
      </tr>`).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    table{width:100%;border-collapse:collapse;font-size:11px;margin-top:12px}th{background:#f5e8cc;color:#7a5200;padding:5px 6px;text-align:left;border:0.5px solid #d4c4a0}
    .total{background:#f5f5f0;font-weight:bold}</style></head>
    <body><h1>Champagne Nowack — Traitements — Campagne ${campagne}</h1>
    <p style="color:#9a8870;font-size:12px">${traitsTries.length} traitement(s) — Total cuivre : ${(cuivreTotal/1000).toFixed(3)} kg${cuivreParMois.length>0?" ("+cuivreParMois.map(m=>m.lbl+": "+m.val+"g").join(" / ")+")":""}</p>
    <table><thead><tr><th>N°</th><th>Date</th><th>Opérateur</th><th>Surface</th><th>Produits</th><th>Cuivre</th>${hasObs?"<th>Observations</th>":""}</tr></thead>
    <tbody>${rows}<tr class="total"><td colspan="5">TOTAL</td><td>${(cuivreTotal/1000).toFixed(3)} kg</td>${hasObs?"<td></td>":""}</tr></tbody></table>
    </body></html>`;
    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
  };

  const exportBiodynamiePDF = (campagne, biodys) => {
    const tries = [...biodys].sort((a,b)=>new Date(a.date)-new Date(b.date));
    const hasObs = tries.some(b=>b.observations);
    const rows = tries.map(b=>`<tr>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0">${fmt(b.date)}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right">${b.surface||"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;font-weight:600;color:#2d6a00">${b.produit||"-"}</td>
        ${hasObs?`<td style="padding:5px 6px;border:0.5px solid #e0e8f0;font-style:italic;color:#6a5838;font-size:10px">${b.observations||""}</td>`:""}
      </tr>`).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    table{width:100%;border-collapse:collapse;font-size:11px;margin-top:12px}th{background:#f5e8cc;color:#7a5200;padding:5px 6px;text-align:left;border:0.5px solid #d4c4a0}</style></head>
    <body><h1>Champagne Nowack — Biodynamie — Campagne ${campagne}</h1>
    <p style="color:#9a8870;font-size:12px">${tries.length} passage(s) biodynamique(s)</p>
    <table><thead><tr><th>Date</th><th>Surface</th><th>Produit</th>${hasObs?"<th>Observations</th>":""}</tr></thead>
    <tbody>${rows}</tbody></table>
    </body></html>`;
    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
  };

  const exportAmendementsPDF = (campagne, amends, surfExpl=0) => {
    const tries = [...amends].sort((a,b)=>(a.timestamp||"").localeCompare(b.timestamp||""));
    const hasObs = tries.some(a=>a.observations||a.parcelle);
    const nTotalSum = tries.reduce((s,a)=>s+(parseFloat(a.nTotal)||0),0);
    const surfSum = tries.reduce((s,a)=>s+(parseFloat(a.surface)||0),0);
    const rows = tries.map(a=>`<tr>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right">${a.surface||"-"} ha</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;font-weight:600;color:#2C3E50">${a.produit||"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right">${a.quantite||"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right;font-weight:600;color:#2d6a00">${a.nTotal?a.nTotal+" kg":"-"}</td>
        <td style="padding:5px 6px;border:0.5px solid #e0e8f0;text-align:right">${a.nParHa?a.nParHa+" kg/ha":"-"}</td>
        ${hasObs?`<td style="padding:5px 6px;border:0.5px solid #e0e8f0;font-style:italic;color:#6a5838;font-size:10px">${[a.parcelle,a.observations].filter(Boolean).join(" — ")}</td>`:""}
      </tr>`).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    table{width:100%;border-collapse:collapse;font-size:11px;margin-top:12px}th{background:#f5e8cc;color:#7a5200;padding:5px 6px;text-align:left;border:0.5px solid #d4c4a0}
    .total{background:#f5f5f0;font-weight:bold}</style></head>
    <body><h1>Champagne Nowack — Amendements — Campagne ${campagne}</h1>
    <p style="color:#9a8870;font-size:12px">${tries.length} amendement(s) — Total azote : ${Math.round(nTotalSum*100)/100} kg N</p>
    ${surfExpl>0?`<p style="font-size:13px;color:#2d6a00;font-weight:bold">Surface exploitée : ${surfExpl} ha — Ratio : ${Math.round(nTotalSum/surfExpl*100)/100} kg N/ha</p>`:""}
    <table><thead><tr><th>Surface</th><th>Produit</th><th>Quantité</th><th>N total</th><th>N/ha</th>${hasObs?"<th>Observations</th>":""}</tr></thead>
    <tbody>${rows}<tr class="total"><td style="text-align:right">${Math.round(surfSum*1000)/1000} ha</td><td colspan="2">TOTAL</td><td style="text-align:right">${Math.round(nTotalSum*100)/100} kg</td><td></td>${hasObs?"<td></td>":""}</tr></tbody></table>
    </body></html>`;
    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
  };

  const exportVendangeCSV = (annee, vAnnee) => {
    const headers = ["Date","Heure","Parcelles","Cuvee creee","Marc","Kg","HL","Degre","Acidite","SO2","pH","Dest. Marc","Cuve Taille","Vol Taille","Cuve Cuvee A","Vol Cuvee A","Cuve Cuvee B","Vol Cuvee B","Operateur","Observations"];
    const rows = vAnnee.map(v=>{
      const parcs = (v.parcelleIds&&v.parcelleIds.length>0) ? v.parcelleIds.map(id=>parcelles.find(p=>p.id===id)?.nom||id).join(" + ") : (parcelles.find(p=>p.id===v.parcelleId)?.nom||"");
      const cuveTaille = cuvesCuverie.find(c=>c.id===v.cuveTailleId)?.nom||v.cuveTailleId||"";
      const cuveA = cuvesCuverie.find(c=>c.id===v.cuveCuveeId)?.nom||v.cuveCuveeId||"";
      const cuveB = cuvesCuverie.find(c=>c.id===v.cuveCuveeBId)?.nom||v.cuveCuveeBId||"";
      return [fmt(v.date),v.heure||"",parcs,v.cuveeCreee||"",v.numeroMarc||"",v.poidsMarcKg||"",v.volumeHL||"",v.degreePotentiel||"",v.acidite||"",v.so2||"",v.ph||"",v.destinationMarc||"maison",cuveTaille,v.volumeTaille||"",cuveA,v.volumeCuvee||"",cuveB,v.volumeCuveeB||"",v.operateur||"",v.observations||""];
    });
    const csv = [headers,...rows].map(r=>r.map(c=>'"'+String(c).replace(/"/g,'""')+'"').join(";")).join("\n");
    const blob = new Blob(["﻿"+csv],{type:"text/csv;charset=utf-8;"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href=url; a.download=`vendange_${annee}.csv`; a.click();
    URL.revokeObjectURL(url);
  };

  const exportVendangePDF = (annee, vAnneeComplete, destFilter="", clientFilter="") => {
    const parcsNom = (v) => {
      const idsArr = v.parcelleIds&&v.parcelleIds.length>0 ? v.parcelleIds : (v.parcelleId?[v.parcelleId]:[]);
      const noms = idsArr.map(id=>parcelles.find(p=>p.id===id)?.nom).filter(Boolean);
      if(noms.length>0) return noms.join(" + ");
      // Repli : si les ids ne correspondent a rien, tenter l'autre champ (donnees anciennes desynchronisees)
      const idsAlt = (v.parcelleIds&&v.parcelleIds.length>0) ? (v.parcelleId?[v.parcelleId]:[]) : (v.parcelleIds||[]);
      const nomsAlt = idsAlt.map(id=>parcelles.find(p=>p.id===id)?.nom).filter(Boolean);
      return nomsAlt.length>0 ? nomsAlt.join(" + ") : "-";
    };
    const isBio = isBioVendange;
    // Filtre par destination du marc (maison / negoce (total+partiel) / prestation / tous)
    const vAnneeDest = !destFilter ? vAnneeComplete : vAnneeComplete.filter(v=>{
      const d = v.destinationMarc||"maison";
      if(destFilter==="maison") return d==="maison"||d==="negoce_partiel";
      if(destFilter==="negoce") return d==="negoce_total"||d==="negoce_partiel";
      if(destFilter==="prestation") return d==="prestation";
      return true;
    });
    // Filtre par client (prestation) ou negociant (negoce) : n'envoyer que le rapport de ce client
    const vAnnee = (destFilter==="prestation"&&clientFilter) ? vAnneeDest.filter(v=>v.clientPrestation===clientFilter)
      : (destFilter==="negoce"&&clientFilter) ? vAnneeDest.filter(v=>v.clientNegoce===clientFilter)
      : vAnneeDest;
    const destLabel = destFilter==="maison"?" — Maison":destFilter==="negoce"?" — Négoce"+(clientFilter?" — "+clientFilter:""):destFilter==="prestation"?" — Prestation pressurage"+(clientFilter?" — "+clientFilter:""):"";
    // Part reellement partie chez le negoce pour une ligne donnee (pas le marc total, notamment pour le "partiel")
    const propNegoceRow = (v) => { const kg=parseFloat(v.poidsMarcKg)||0, kgN=parseFloat(v.kgVendusNegoce)||0; return kg>0?kgN/kg:0; };
    const kgNegoceRow = (v) => v.destinationMarc==="negoce_total" ? (parseFloat(v.poidsMarcKg)||0) : v.destinationMarc==="negoce_partiel" ? (parseFloat(v.kgVendusNegoce)||0) : 0;
    const hlNegoceRow = (v) => v.destinationMarc==="negoce_total" ? (parseFloat(v.volumeHL)||0) : v.destinationMarc==="negoce_partiel" ? (parseFloat(v.volumeHL)||0)*propNegoceRow(v) : 0;
    // Part restee maison pour une ligne donnee (pas le marc total pour un "partiel")
    const kgMaisonRow = (v) => v.destinationMarc==="negoce_partiel" ? (parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0) : (parseFloat(v.poidsMarcKg)||0);
    const hlMaisonRow = (v) => v.destinationMarc==="negoce_partiel" ? (parseFloat(v.volumeHL)||0)*(1-propNegoceRow(v)) : (parseFloat(v.volumeHL)||0);
    const baseTotaux = destFilter==="prestation" ? vAnnee : vAnnee.filter(v=>v.destinationMarc!=="prestation");
    const kgTotal = destFilter==="negoce" ? baseTotaux.reduce((s,v)=>s+kgNegoceRow(v),0) : destFilter==="maison" ? baseTotaux.reduce((s,v)=>s+kgMaisonRow(v),0) : baseTotaux.reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
    const hlTotal = destFilter==="negoce" ? baseTotaux.reduce((s,v)=>s+hlNegoceRow(v),0) : destFilter==="maison" ? baseTotaux.reduce((s,v)=>s+hlMaisonRow(v),0) : baseTotaux.reduce((s,v)=>s+(parseFloat(v.volumeHL)||0),0);
    const kgPrestation = vAnnee.filter(v=>v.destinationMarc==="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
    const kgMaison = vAnnee.reduce((s,v)=>{
      if(!v.destinationMarc||v.destinationMarc==="maison") return s+(parseFloat(v.poidsMarcKg)||0);
      if(v.destinationMarc==="negoce_partiel") return s+(parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0);
      return s;
    },0);
    const kgNegoce = vAnnee.reduce((s,v)=>{
      if(v.destinationMarc==="negoce_total") return s+(parseFloat(v.poidsMarcKg)||0);
      if(v.destinationMarc==="negoce_partiel") return s+(parseFloat(v.kgVendusNegoce)||0);
      return s;
    },0);
    const destHtml = (v) => v.destinationMarc==="prestation"?"🔄 Prestation"+(v.clientPrestation?" — "+v.clientPrestation:"")+(v.kgPrestation?" ("+parseInt(v.kgPrestation).toLocaleString()+" kg)":""):v.destinationMarc==="negoce_total"?"Negoce total"+(v.clientNegoce?" — "+v.clientNegoce:""):v.destinationMarc==="negoce_partiel"?`Negoce partiel${v.clientNegoce?" — "+v.clientNegoce:""} (${parseInt(v.kgVendusNegoce)||0} kg negoce / ${(parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0)} kg maison)`:"Maison";
    // Definition des colonnes : "always" = toujours affichee, sinon affichee seulement si au moins
    // une ligne du jeu filtre a une valeur non vide pour cette colonne.
    const colonnes = [
      {label:"Date", always:true, html:v=>fmt(v.date)+(v.heure?" "+v.heure:"")},
      {label:"Parcelles", always:true, html:v=>{
        const cep = cepageUniqueVendange(v);
        const badgeCep = cep ? ` <span style="background:${cep.toLowerCase()==="chardonnay"?"#e8c840":"#eef1f4"};color:${cep.toLowerCase()==="chardonnay"?"#5a4a00":"#4A6274"};border-radius:3px;padding:1px 4px;font-size:9px;font-weight:600">🍇 100% ${cep}</span>` : "";
        return parcsNom(v)+(isBio(v)?' <span style="background:#2d6a00;color:#fff;border-radius:3px;padding:1px 4px;font-size:9px">🌿 BIO</span>':"")+badgeCep;
      }},
      {label:"Cuvee", check:v=>v.cuveeCreee, html:v=>v.cuveeCreee||"-"},
      {label:"Marc", check:v=>v.numeroMarc, html:v=>v.numeroMarc||"-"},
      {label:"Pressoir", check:v=>v.typePressoir, html:v=>v.typePressoir==="pai"?"PAI":v.typePressoir==="traditionnel"?"Traditionnel":"-"},
      {label:"Kg", always:true, html:v=> destFilter==="negoce" ? (kgNegoceRow(v)?Math.round(kgNegoceRow(v)).toLocaleString()+" kg":"-") : destFilter==="maison" ? (kgMaisonRow(v)?Math.round(kgMaisonRow(v)).toLocaleString()+" kg":"-") : (v.poidsMarcKg?parseInt(v.poidsMarcKg).toLocaleString()+" kg":"-")},
      {label:"HL", always:true, html:v=> destFilter==="negoce" ? (hlNegoceRow(v)?hlNegoceRow(v).toFixed(2)+" HL":"-") : destFilter==="maison" ? (hlMaisonRow(v)?hlMaisonRow(v).toFixed(2)+" HL":"-") : (v.volumeHL?v.volumeHL+" HL":"-")},
      {label:"Destination", check:()=>!destFilter, html:destHtml},
      {label:"Client", always:(destFilter==="prestation"||destFilter==="negoce")&&!clientFilter, check:v=>v.clientPrestation||v.clientNegoce, html:v=>v.clientPrestation||v.clientNegoce||"-"},
      {label:"N° DAE", always:destFilter==="negoce", check:v=>v.numeroDAE, html:v=>v.numeroDAE||"-"},
      {label:"Degre", check:v=>v.degreePotentiel, html:v=>v.degreePotentiel?v.degreePotentiel+"%":"-"},
      {label:"Acidite", check:v=>v.acidite, html:v=>v.acidite?v.acidite+" g/L":"-"},
      {label:"SO2", check:v=>v.so2, html:v=>v.so2?v.so2+" mg/L":"-"},
      {label:"pH", check:v=>v.ph, html:v=>v.ph||"-"},
      {label:"Cuve Taille", check:v=>v.cuveTailleId, html:v=>(cuvesCuverie.find(c=>c.id===v.cuveTailleId)?.nom||"-")+(v.volumeTaille?" ("+v.volumeTaille+" HL)":"")},
      {label:"Cuve Cuvee A", check:v=>v.cuveCuveeId, html:v=>(cuvesCuverie.find(c=>c.id===v.cuveCuveeId)?.nom||"-")+(v.volumeCuvee?" ("+v.volumeCuvee+" HL)":"")},
      {label:"Cuve Cuvee B", check:v=>v.cuveCuveeBId, html:v=>(cuvesCuverie.find(c=>c.id===v.cuveCuveeBId)?.nom||"-")+(v.volumeCuveeB?" ("+v.volumeCuveeB+" HL)":"")},
      {label:"Produits ajoutes", check:v=>destFilter!=="negoce"&&v.produitsAjoutes&&v.produitsAjoutes.length>0, html:v=>v.produitsAjoutes&&v.produitsAjoutes.length>0?v.produitsAjoutes.map(p=>p.nom+(p.dose?" "+p.dose:"")+(p.lot?" (Lot:"+p.lot+")":"")).join(", "):"-"},
      {label:"Observations", always:destFilter==="prestation"||destFilter==="negoce", check:v=>v.observations, html:v=>v.observations||"-", style:'font-style:italic;color:#6a5838'},
    ].filter(col => col.always || vAnnee.some(v=>col.check(v)));
    const rows = vAnnee.map(v=>`<tr>${colonnes.map(col=>`<td${col.style?` style="${col.style}"`:""}>${col.html(v)}</td>`).join("")}</tr>`).join("");
    const idxKg = Math.max(1,colonnes.findIndex(c=>c.label==="Kg"));
    const totalRowHtml = `<td colspan="${idxKg}">TOTAL</td>` + colonnes.slice(idxKg).map(col=>{
      if(col.label==="Kg") return `<td>${kgTotal.toLocaleString()} kg</td>`;
      if(col.label==="HL") return `<td>${hlTotal.toFixed(2)} HL</td>`;
      if(col.label==="Destination") return `<td>Maison: ${kgMaison.toLocaleString()} kg / Negoce: ${kgNegoce.toLocaleString()} kg</td>`;
      return `<td></td>`;
    }).join("");
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
    <style>body{font-family:Georgia,serif;margin:20px;color:#1a1205}h1{color:#7a5200;border-bottom:1px solid #d4c4a0;padding-bottom:8px}
    table{width:100%;border-collapse:collapse;font-size:10px}th{background:#f5e8cc;color:#7a5200;padding:5px;text-align:left;border:0.5px solid #d4c4a0}
    td{padding:4px 5px;border:0.5px solid #ede5d4}tr:nth-child(even){background:#fffdf7}.total{background:#f5f5f0;font-weight:bold}</style></head>
    <body><h1>Champagne Nowack — Campagne ${annee}${destLabel}</h1>
    <p style="color:#9a8870;font-size:12px">${baseTotaux.length} apport(s) — Total : ${kgTotal.toLocaleString()} kg / ${hlTotal.toFixed(2)} HL${!destFilter?` — Maison : ${kgMaison.toLocaleString()} kg — Negoce : ${kgNegoce.toLocaleString()} kg${kgPrestation>0?" — Prestation : "+kgPrestation.toLocaleString()+" kg":""}`:""}</p>
    <table><thead><tr>${colonnes.map(col=>`<th>${col.label}</th>`).join("")}</tr></thead>
    <tbody>${rows}<tr class="total">${totalRowHtml}</tr></tbody></table>
    </body></html>`;
    const w = window.open("","_blank");
    w.document.write(html);
    w.document.close();
    setTimeout(()=>w.print(),500);
  };

  const submitVendange = () => {
    if(!vendangeForm.parcelleId&&(!vendangeForm.parcelleIds||vendangeForm.parcelleIds.length===0)) return alert("Selectionner au moins une parcelle.");
    if(!vendangeForm.date) return alert("La date est requise.");
    const v = { id:editingVendange?editingVendange.id:`vend_${Date.now()}`, ...vendangeForm, timestamp:new Date().toISOString() };
    if(editingVendange) {
      setVendanges(prev=>prev.map(x=>x.id===editingVendange.id?v:x));
      // Recalculer la difference de volumes pour les cuves cuverie
      const cuveIds = [...new Set([
        editingVendange.cuveTailleId, editingVendange.cuveCuveeId, editingVendange.cuveCuveeBId, editingVendange.cuveBourbesId,
        v.cuveTailleId, v.cuveCuveeId, v.cuveCuveeBId, v.cuveBourbesId
      ].filter(Boolean))];
      if(cuveIds.length>0) {
        setCuvesCuverie(prev=>{
          const next = prev.map(c=>{
            if(!cuveIds.includes(c.id)) return c;
            // Volume ancien
            const oldVol = [
              {id:editingVendange.cuveTailleId, vol:editingVendange.volumeTaille},
              {id:editingVendange.cuveCuveeId, vol:editingVendange.volumeCuvee},
              {id:editingVendange.cuveCuveeBId, vol:editingVendange.volumeCuveeB},
              {id:editingVendange.cuveBourbesId, vol:editingVendange.volumeBourbes},
            ].filter(u=>u.id===c.id).reduce((s,u)=>s+(parseFloat(u.vol)||0),0);
            // Volume nouveau
            const newVol = [
              {id:v.cuveTailleId, vol:v.volumeTaille},
              {id:v.cuveCuveeId, vol:v.volumeCuvee},
              {id:v.cuveCuveeBId, vol:v.volumeCuveeB},
              {id:v.cuveBourbesId, vol:v.volumeBourbes},
            ].filter(u=>u.id===c.id).reduce((s,u)=>s+(parseFloat(u.vol)||0),0);
            const diff = newVol - oldVol;
            if(diff===0) return c;
            const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)+diff);
            fbSave("cuvesCuverie", c.id, updated);
            return updated;
          });
          return next;
        });
      }
    } else {
      setVendanges(prev=>[v,...prev]);
      const vol = parseFloat(vendangeForm.volumeRecolte)||0;
      if(vendangeForm.nouvelleCuveNom.trim()) {
        const cuve = {
          id:vendangeForm.nouvelleCuveNom.trim(),
          appellation:"vins_clairs_"+vendangeForm.annee,
          denomination:parcelles.find(p=>p.id===vendangeForm.parcelleId)?.nom||"Vendange",
          millesime:+vendangeForm.annee,
          volume:parseFloat(vendangeForm.nouvelleCuveVolume)||Math.ceil(vol*1.1),
          tonnelier:"",grain:"",chauffe:"",certif:isBioVendange(v)?"BIO":"",statut:"actif",
          contenuActuel:vol, marc:vendangeForm.numeroMarc||"",
          commentaire:`Marc ${vendangeForm.numeroMarc||"-"} - Vendange ${vendangeForm.annee} - ${parcelles.find(p=>p.id===vendangeForm.parcelleId)?.nom||""}`,
        };
        setTonneaux(prev=>[...prev,cuve]); saveTonneau(cuve);
      } else if(vendangeForm.cuveReception) {
        setTonneaux(prev=>{ const upd=prev.map(t=>t.id===vendangeForm.cuveReception?{...t,contenuActuel:Math.min(t.volume,t.contenuActuel+vol)}:t); upd.filter(t=>t.id===vendangeForm.cuveReception).forEach(t=>saveTonneau(t)); return upd; });
      }
    }
    saveVendange(v);
    // Mettre a jour les cuves de cuverie (taille, cuvee A, cuvee B, bourbes)
    if(!editingVendange) {
      // Mise a jour groupee des cuves cuverie
      const updates = [
        {id:vendangeForm.cuveTailleId, vol:vendangeForm.volumeTaille},
        {id:vendangeForm.cuveCuveeId,  vol:vendangeForm.volumeCuvee},
        {id:vendangeForm.cuveCuveeBId, vol:vendangeForm.volumeCuveeB},
        {id:vendangeForm.cuveBourbesId,vol:vendangeForm.volumeBourbes},
      ].filter(u=>u.id&&u.vol&&parseFloat(u.vol)>0);
      if(updates.length>0) {
        setCuvesCuverie(prev=>{
          const next = prev.map(c=>{
            const u = updates.find(u=>u.id===c.id);
            if(u) {
              const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+(parseFloat(u.vol)||0))*100)/100)};
              fbSave("cuvesCuverie", c.id, updated);
              return updated;
            }
            return c;
          });
          return next;
        });
      }
    }

    if(!editingVendange) { tonneaux.forEach(t=>saveTonneau(t)); }
    setVendangeForm(VENDANGE_EMPTY); setEditingVendange(null); setShowVendangeForm(false);
  };

  const annulerMouvement = (mvt) => {
    if(!window.confirm("Annuler ce mouvement et restaurer les volumes ?")) return;
    const vol = parseFloat(mvt.volume)||0;
    let upd = [...tonneaux];
    if(mvt.type==="soutirage" && mvt.futSource?.[0] && mvt.futDest){
      upd=upd.map(t=>{ if(t.id===mvt.futSource[0]) return{...t,contenuActuel:Math.min(t.volume,t.contenuActuel+vol),statut:"actif"}; if(t.id===mvt.futDest){ const c=Math.max(0,t.contenuActuel-vol); return estVide(c) ? viderFut(t) : {...t,contenuActuel:c}; } return t; });
    } else if(["ecoulage","perte"].includes(mvt.type) && mvt.futSource?.[0]){
      upd=upd.map(t=>t.id===mvt.futSource[0]?{...t,contenuActuel:Math.min(t.volume,t.contenuActuel+vol)}:t);
    } else if(["remplissage","ouillage"].includes(mvt.type) && mvt.futDest){
      upd=upd.map(t=>t.id===mvt.futDest?{...t,contenuActuel:Math.max(0,t.contenuActuel-vol)}:t);
    } else if(mvt.type==="assemblage"){
      if(!window.confirm("L'assemblage ne peut pas etre restaure automatiquement. Supprimer quand meme ?")) return;
    } else if(mvt.type==="entonnage") {
      // Remettre le volume dans la cuve cuverie (supporte ancienne et nouvelle structure)
      if(mvt.isCuveSrc) {
        // Mouvement de la cuve source - remettre son volume
        const volHL = (parseInt(mvt.volume)||0)/100;
        setCuvesCuverie(prev=>prev.map(c=>{
          if(c.id===mvt.entonnageCuveId) {
            const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+volHL)*100)/100)};
            fbSave("cuvesCuverie", c.id, updated);
            return updated;
          }
          return c;
        }));
      } else if(mvt.futDest) {
        // Mouvement du fut destination - deduire son volume
        const volL = parseInt(mvt.volume)||0;
        upd = upd.map(t=>{
          if(t.id===mvt.futDest) return {...t, contenuActuel:Math.max(0,(t.contenuActuel||0)-volL)};
          return t;
        });
      }
    }
    setTonneaux(upd);
    upd.forEach(t=>saveTonneau(t));
    setMouvements(prev=>prev.filter(m=>m.id!==mvt.id));
    deleteMouvementFb(mvt.id);
  };

  // Anciens mouvements enregistrés avec plusieurs fûts d'un coup (avant le 08/12/2026)
  const estMvtGroupeAncien = (m) => !m.groupeId && !["assemblage","soutirage","ecoulage"].includes(m.type) && (m.futSource||[]).length>1;
  // Les découper en un mouvement par fût (même date, opérateur, produit, dosage, lot, notes), reliés par un groupe
  const separerAnciensMvtsGroupes = () => {
    const anciens = mouvements.filter(estMvtGroupeAncien);
    if(!anciens.length) return;
    const nbFuts = anciens.reduce((x,m)=>x+m.futSource.length,0);
    if(!window.confirm(`Découper ${anciens.length} ancien(s) mouvement(s) groupé(s) en ${nbFuts} mouvements, un par fût ?\n\nLes volumes des fûts ne sont pas modifiés.`)) return;
    const nouveaux = []; const base = Date.now();
    anciens.forEach((m,gi)=>{
      const groupeId = `grp_${base}_${gi}`;
      m.futSource.forEach((futId,i)=>{
        nouveaux.push({
          ...m,
          id:`${base}_${gi}_${i}`,
          futSource:[futId],
          // l'ancien volume était global : on le garde à part pour ne pas l'attribuer à chaque fût
          volume: m.type==="vidange" ? "" : (m.volume&&m.futSource.length>1 ? "" : m.volume||""),
          ...(m.volume ? {volumeGroupeOrigine:String(m.volume)} : {}),
          groupeId, nbFutsGroupe:m.futSource.length, decoupeDe:m.id,
        });
      });
    });
    const idsAnciens = new Set(anciens.map(m=>m.id));
    setMouvements(prev=>[...nouveaux, ...prev.filter(m=>!idsAnciens.has(m.id))]);
    nouveaux.forEach(m=>saveMouvement(m));
    anciens.forEach(m=>deleteMouvementFb(m.id));
    alert(`${anciens.length} mouvement(s) découpé(s) en ${nouveaux.length} mouvements.`);
  };

  // Supprimer tous les mouvements d'un même groupe (ajout de produit / bâtonnage sur plusieurs fûts)
  const supprimerGroupeMvt = (groupeId) => {
    const liste = mouvements.filter(m=>m.groupeId===groupeId);
    if(!liste.length) return;
    if(!window.confirm(`Supprimer ce mouvement sur les ${liste.length} fûts ?`)) return;
    setMouvements(prev=>prev.filter(m=>m.groupeId!==groupeId));
    liste.forEach(m=>deleteMouvementFb(m.id));
  };

  // Notes de degustation
  const openEditNote = (note) => {
    setEditingNote(note);
    setEditNoteForm({boise:note.boise??'',longueur:note.longueur??'',noteG:note.noteG??'',commentaire:note.commentaire||'',date:note.date||''});
    setShowEditDeg(true);
  };
  const saveEditNote = () => {
    const updated = {...editingNote,
      boise:   editNoteForm.boise!==''?parseFloat(editNoteForm.boise):null,
      longueur:editNoteForm.longueur!==''?parseFloat(editNoteForm.longueur):null,
      noteG:   editNoteForm.noteG!==''?parseFloat(editNoteForm.noteG):null,
      commentaire:editNoteForm.commentaire,
      date:editNoteForm.date,
    };
    setDegustations(prev=>prev.map(d=>{
      // Si la date a change, on l'applique a toutes les notes de la meme session
      // (meme fut + meme session) pour rester cohérent, en plus de la note modifiee.
      if(d.id===editingNote.id) return updated;
      if(editNoteForm.date!==editingNote.date && d.futId===editingNote.futId && d.session===editingNote.session) {
        const alsoUpdated = {...d, date:editNoteForm.date};
        saveDegustation(alsoUpdated);
        return alsoUpdated;
      }
      return d;
    }));
    saveDegustation(updated);
    setShowEditDeg(false); setEditingNote(null);
  };
  const deleteNote = (id) => {
    if(!window.confirm("Supprimer cette note ?")) return;
    setDegustations(prev=>prev.filter(d=>d.id!==id)); deleteDegustationFb(id);
  };

  const submitMouvement = () => {
    if(!mvtForm.operateur) return alert("Opérateur requis.");
    const vol = parseFloat(mvtForm.volume)||0;
    let upd = [...tonneaux];
    if(mvtForm.type==="soutirage" && mvtForm.futSource[0] && mvtForm.futDest){
      const srcId = mvtForm.futSource[0], destId = mvtForm.futDest;
      const srcIsCuve = srcId.startsWith("cuve_"), destIsCuve = destId.startsWith("cuve_");
      if(!srcIsCuve) {
        upd=upd.map(t=>{ if(t.id===srcId){ const c=Math.max(0,t.contenuActuel-vol); return estVide(c) ? viderFut(t) : {...t,contenuActuel:c}; } if(!destIsCuve && t.id===destId) return{...t,contenuActuel:Math.min(t.volume,t.contenuActuel+vol),statut:"actif"}; return t; });
      } else if(!destIsCuve) {
        upd=upd.map(t=>t.id===destId?{...t,contenuActuel:Math.min(t.volume,t.contenuActuel+vol),statut:"actif"}:t);
      }
      if(srcIsCuve||destIsCuve) {
        setCuvesCuverie(prev=>prev.map(c=>{
          let delta=0;
          if(srcIsCuve && c.id===srcId.replace("cuve_","")) delta -= vol/100;
          if(destIsCuve && c.id===destId.replace("cuve_","")) delta += vol/100;
          if(delta!==0) {
            const newHL = (parseFloat(c.contenuActuelHL)||0)+delta;
            const updated = delta<0 ? majCuveContenu(c,newHL) : {...c, contenuActuelHL:String(Math.round(newHL*100)/100)};
            fbSave("cuvesCuverie",c.id,updated);
            return updated;
          }
          return c;
        }));
      }
    } else if(mvtForm.type==="assemblage" && mvtForm.futDest){
      const tot=mvtForm.futSource.reduce((s,id)=>s+(parseFloat(mvtForm.assemblageVolumes[id])||getTonneau(id)?.contenuActuel||0),0);
      upd=upd.map(t=>{
        if(mvtForm.futSource.includes(t.id)) {
          const volPris = parseFloat(mvtForm.assemblageVolumes[t.id])||t.contenuActuel||0;
          const reste = Math.max(0,(t.contenuActuel||0)-volPris);
          return estVide(reste) ? viderFut(t) : {...t, contenuActuel:reste};
        }
        if(t.id===mvtForm.futDest && mvtForm.type!=="assemblage") return{...t,contenuActuel:Math.min(t.volume,(t.contenuActuel||0)+tot)};
        return t;
      });
      // For assemblage, update cuverie destination
      if(mvtForm.type==="assemblage" && mvtForm.futDest) {
        const totHL = tot/100;
        setCuvesCuverie(prev=>prev.map(c=>{
          if(c.id===mvtForm.futDest) {
            const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+totHL)*100)/100)};
            fbSave("cuvesCuverie", c.id, updated);
            return updated;
          }
          return c;
        }));
      }
    } else if(mvtForm.type==="perte" && mvtForm.futSource.length>0){
      upd=upd.map(t=>{
        if(mvtForm.futSource.includes(t.id)) { const volPerte=parseFloat(mvtForm.perteVolumes[t.id])||0; const c=Math.max(0,(t.contenuActuel||0)-volPerte); return estVide(c) ? viderFut(t) : {...t,contenuActuel:c}; }
        return t;
      });
      const cuvePertes = mvtForm.futSource.filter(id=>id.startsWith("cuve_"));
      if(cuvePertes.length>0) {
        setCuvesCuverie(prev=>prev.map(c=>{
          const key = "cuve_"+c.id;
          if(cuvePertes.includes(key)) {
            const volPerte = parseFloat(mvtForm.perteVolumes[key])||0;
            const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(volPerte/100));
            fbSave("cuvesCuverie", c.id, updated);
            return updated;
          }
          return c;
        }));
      }
    } else if(mvtForm.type==="ecoulage" && mvtForm.futSource[0]){
      const srcId = mvtForm.futSource[0];
      if(srcId.startsWith("cuve_")) {
        setCuvesCuverie(prev=>prev.map(c=>{
          if(c.id===srcId.replace("cuve_","")) {
            const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(vol/100));
            fbSave("cuvesCuverie",c.id,updated);
            return updated;
          }
          return c;
        }));
      } else {
        upd=upd.map(t=>{ if(t.id===srcId){ const c=Math.max(0,t.contenuActuel-vol); return estVide(c) ? viderFut(t) : {...t,contenuActuel:c}; } return t; });
      }
    } else if(mvtForm.type==="vidange"){
      upd=upd.map(t=>mvtForm.futSource.includes(t.id)?viderFut(t):t);
      const cuveVidanges = mvtForm.futSource.filter(id=>id.startsWith("cuve_"));
      if(cuveVidanges.length>0) {
        setCuvesCuverie(prev=>prev.map(c=>{
          if(cuveVidanges.includes("cuve_"+c.id)) {
            const updated = {...c, contenuActuelHL:"0", notes:"", isBio:false};
            fbSave("cuvesCuverie",c.id,updated);
            return updated;
          }
          return c;
        }));
      }
    } else if(mvtForm.type==="ouillage" && mvtForm.futSource[0]){
      const srcId = mvtForm.futSource[0];
      const srcIsCuve = srcId.startsWith("cuve_");
      const volTotalOuillage = (mvtForm.ouillageDestFuts||[]).reduce((s,ef)=>s+(parseFloat(ef.volume)||0),0);
      const destFutsList = (mvtForm.ouillageDestFuts||[]).filter(ef=>ef.futId&&!ef.futId.startsWith("cuve_")&&parseFloat(ef.volume)>0);
      const destCuvesList = (mvtForm.ouillageDestFuts||[]).filter(ef=>ef.futId&&ef.futId.startsWith("cuve_")&&parseFloat(ef.volume)>0);
      upd=upd.map(t=>{
        if(!srcIsCuve && t.id===srcId) return {...t,contenuActuel:Math.max(0,(t.contenuActuel||0)-volTotalOuillage)};
        const ef=destFutsList.find(ef=>ef.futId===t.id);
        if(ef) return {...t,contenuActuel:Math.min(t.volume,(t.contenuActuel||0)+(parseFloat(ef.volume)||0))};
        return t;
      });
      if(srcIsCuve || destCuvesList.length>0) {
        setCuvesCuverie(prev=>prev.map(c=>{
          let delta=0;
          if(srcIsCuve && c.id===srcId.replace("cuve_","")) delta -= volTotalOuillage/100;
          const ef = destCuvesList.find(ef=>ef.futId==="cuve_"+c.id);
          if(ef) delta += (parseFloat(ef.volume)||0)/100;
          if(delta!==0) {
            const newHL = (parseFloat(c.contenuActuelHL)||0)+delta;
            const updated = delta<0 ? majCuveContenu(c,newHL) : {...c, contenuActuelHL:String(Math.round(newHL*100)/100)};
            fbSave("cuvesCuverie",c.id,updated);
            return updated;
          }
          return c;
        }));
      }
    } else if(mvtForm.type==="remplissage" && mvtForm.futDest){
      if(mvtForm.futDest.startsWith("cuve_")) {
        setCuvesCuverie(prev=>prev.map(c=>{
          if(c.id===mvtForm.futDest.replace("cuve_","")) {
            const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+(vol/100))*100)/100)};
            fbSave("cuvesCuverie",c.id,updated);
            return updated;
          }
          return c;
        }));
      } else {
        upd=upd.map(t=>t.id===mvtForm.futDest?{...t,contenuActuel:Math.min(t.volume,t.contenuActuel+vol)}:t);
      }
    } else if(mvtForm.type==="distillerie"){
      const sourcesFuts = (mvtForm.distillerieSources||[]).filter(ds=>ds.id&&!ds.id.startsWith("cuve_")&&parseFloat(ds.volume)>0);
      upd=upd.map(t=>{
        const ds = sourcesFuts.find(ds=>ds.id===t.id);
        if(ds) { const c=Math.max(0,(t.contenuActuel||0)-(parseFloat(ds.volume)||0)); return estVide(c) ? viderFut(t) : {...t,contenuActuel:c}; }
        return t;
      });
    }
    setTonneaux(upd);
    // Sauvegarder uniquement les tonneaux modifies
    upd.forEach((t,i) => {
      const orig = tonneaux[i];
      if(!orig || JSON.stringify(t) !== JSON.stringify(orig)) saveTonneau(t);
    });

    // Entonnage: mettre a jour les cuves cuverie sources et les futs destination
    if(mvtForm.type==="entonnage" && (mvtForm.entonnageCuves||[]).some(ec=>ec.cuveId)) {
      const cuves = mvtForm.entonnageCuves||[];
      // Deduire de chaque cuve source
      setCuvesCuverie(prev=>prev.map(c=>{
        const ec = cuves.find(ec=>ec.cuveId===c.id);
        if(ec && parseFloat(ec.volume)>0) {
          const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(parseFloat(ec.volume)||0));
          fbSave("cuvesCuverie", c.id, updated);
          return updated;
        }
        return c;
      }));
      // Ajouter dans les futs destination (en L) + reporter le marc + appellation
      const cuvesSrc = mvtForm.entonnageCuves||[];
      // Tous les marcs et cuvees des cuves sources
      const allMarcs = cuvesSrc.map(ec=>{ const vd=vendanges.find(v=>v.id===ec.vendangeId); return vd?.numeroMarc||null; }).filter(Boolean);
      const allCuvees = cuvesSrc.map(ec=>{ const vd=vendanges.find(v=>v.id===ec.vendangeId); return vd?.cuveeCreee||null; }).filter(Boolean);
      const allCepages = [...new Set(cuvesSrc.flatMap(ec=>{ const vd=vendanges.find(v=>v.id===ec.vendangeId); const ids=vd?.parcelleIds&&vd.parcelleIds.length>0?vd.parcelleIds:(vd?.parcelleId?[vd.parcelleId]:[]); return ids.map(id=>parcelles.find(p=>p.id===id)?.cepage).filter(Boolean); }))];
      const vendangeSource = cuvesSrc[0]?.vendangeId ? vendanges.find(v=>v.id===cuvesSrc[0].vendangeId) : null;
      const anneeVendange = vendangeSource?.annee || new Date().getFullYear().toString();
      const cuveSrc = cuvesSrc.length>0 ? cuvesCuverie.find(c=>c.id===cuvesSrc[0].cuveId) : null;
      const updFuts = tonneaux.map(t=>{
        const ef = (mvtForm.entonnageFuts||[]).find(ef=>ef.futId===t.id);
        if(ef && parseFloat(ef.volume)>0) {
          const volL = Math.round(parseFloat(ef.volume)*100);
          const updated = {...t,
            contenuActuel:Math.min(t.volume, (t.contenuActuel||0)+volL),
            statut:"actif",
            marc: allMarcs.length>0?allMarcs.join(" + "):t.marc||"",
            denomination: t.denomination||(allCuvees.length>0?allCuvees.join(" + "):"Vin clair "+anneeVendange),
            appellation: t.appellation||("vins_clairs_"+anneeVendange),
            millesime: parseInt(anneeVendange)||t.millesime||null,
            certif: cuvesSrc.every(ec=>{ const vd=vendanges.find(v=>v.id===ec.vendangeId); return vd?.isBio; })?"BIO":t.certif||"",
            cepage: allCepages.length>0?allCepages.join(" + "):t.cepage||"",
          };
          saveTonneau(updated);
          return updated;
        }
        return t;
      });
      setTonneaux(updFuts);
      // Creer un mouvement par fut destination pour tracabilite
      const mvtsEntonnage = (mvtForm.entonnageFuts||[]).filter(ef=>ef.futId&&parseFloat(ef.volume)>0).map((ef,i)=>({
        id:(Date.now()+i+100).toString(),
        type:"entonnage",
        date:mvtForm.date,
        operateur:mvtForm.operateur,
        futSource:[],
        futDest:ef.futId,
        volume:String(Math.round(parseFloat(ef.volume)*100)),
        notes:`Entonnage depuis ${cuvesSrc.map(ec=>cuvesCuverie.find(c=>c.id===ec.cuveId)?.nom||ec.cuveId).join(" + ")}${allMarcs.length>0?" - Marc "+allMarcs.join(" + "):""}${allCuvees.length>0?" - "+allCuvees.join(" + "):""}`,
        cuveeCreee:allCuvees.join(" + ")||"",
        denominationFut:(()=>{ const fut=tonneaux.find(t=>t.id===ef.futId); return fut?.denomination||""; })(),
        entonnageCuveId:mvtForm.entonnageCuveId,
        marcsSources:cuvesSrc.filter(ec=>ec.cuveId&&parseFloat(ec.volume)>0).map(ec=>({ cuveId:ec.cuveId, cuveNom:cuvesCuverie.find(c=>c.id===ec.cuveId)?.nom||ec.cuveId, volumeHL:parseFloat(ec.volume)||0, marc:vendanges.find(v=>v.id===ec.vendangeId)?.numeroMarc||"", cuveeCreee:vendanges.find(v=>v.id===ec.vendangeId)?.cuveeCreee||"" })),
        timestamp:new Date().toISOString()
      }));
      // Creer un mouvement par cuve source
      const mvtsCuveSrc = cuvesSrc.filter(ec=>ec.cuveId&&parseFloat(ec.volume)>0).map((ec,i)=>{
        const vd = vendanges.find(v=>v.id===ec.vendangeId);
        return {
          id:(Date.now()+200+i).toString(),
          type:"entonnage",
          date:mvtForm.date,
          operateur:mvtForm.operateur,
          futSource:[ec.cuveId],
          futDest:"",
          volume:String(Math.round(parseFloat(ec.volume)*100)),
          notes:`Entonnage vers ${(mvtForm.entonnageFuts||[]).filter(ef=>ef.futId).map(ef=>ef.futId).join(", ")}${vd?" - Marc "+vd.numeroMarc:""}`,
          entonnageCuveId:ec.cuveId,
          isCuveSrc:true,
          timestamp:new Date().toISOString()
        };
      });
      setMouvements(prev=>[...mvtsEntonnage,...mvtsCuveSrc,...prev]);
      mvtsEntonnage.forEach(m=>saveMouvement(m));
      mvtsCuveSrc.forEach(m=>saveMouvement(m));
    }

    // Si modification d'un mouvement existant
    if(editingMvt) {
      const updated = {...editingMvt, ...mvtForm, id:editingMvt.id};
      setMouvements(prev=>prev.map(m=>m.id===editingMvt.id?updated:m));
      saveMouvement(updated);
      setEditingMvt(null);
      setShowMvtForm(false);
      setMvtForm({type:"ouillage",date:new Date().toISOString().slice(0,16),operateur:"",futSource:[],futDest:"",volume:"",notes:"",produit:"",dosage:"",numeroLot:""});
      return;
    }
    if(mvtForm.type==="ajout_produit" && !mvtForm.numeroLot.trim()) return alert("Le numéro de lot est obligatoire pour un ajout de produit.");
    // Créer un mouvement par fut pour perte et ouillage
    if(mvtForm.type==="perte" && mvtForm.futSource.length>0) {
      const mvts = mvtForm.futSource.map((futId,i)=>({
        id:(Date.now()+i).toString(),
        ...mvtForm,
        futSource:[futId],
        volume:mvtForm.perteVolumes[futId]||"0",
        timestamp:new Date().toISOString()
      }));
      setMouvements(prev=>[...mvts,...prev]);
      mvts.forEach(m=>saveMouvement(m));
    } else if(mvtForm.type==="ouillage" && (mvtForm.ouillageDestFuts||[]).length>0) {
      const volTotal = (mvtForm.ouillageDestFuts||[]).reduce((s,ef)=>s+(parseFloat(ef.volume)||0),0);
      // Mouvement perte pour le fut source
      const mvtSrc = {
        id:Date.now().toString(),
        type:"perte",
        date:mvtForm.date,
        operateur:mvtForm.operateur,
        futSource:mvtForm.futSource,
        futDest:"",
        volume:String(volTotal),
        notes:"Ouillage - perte de "+volTotal+"L",
        timestamp:new Date().toISOString()
      };
      // Un mouvement ouillage par fut destination
      const mvtsDest = (mvtForm.ouillageDestFuts||[]).filter(ef=>ef.futId&&parseFloat(ef.volume)>0).map((ef,i)=>({
        id:(Date.now()+i+1).toString(),
        type:"ouillage",
        date:mvtForm.date,
        operateur:mvtForm.operateur,
        futSource:[],
        futDest:ef.futId,
        volume:ef.volume,
        notes:"Ouillage depuis "+mvtForm.futSource[0],
        timestamp:new Date().toISOString()
      }));
      const allMvts = [mvtSrc,...mvtsDest];
      setMouvements(prev=>[...allMvts,...prev]);
      allMvts.forEach(m=>saveMouvement(m));
    } else if(mvtForm.type==="distillerie") {
      const sourcesValides = (mvtForm.distillerieSources||[]).filter(ds=>ds.id&&parseFloat(ds.volume)>0);
      if(sourcesValides.length===0) { alert("Ajoutez au moins une source avec un volume."); return; }
      // Deduire les cuves sources (les futs sont deja deduits plus haut)
      const sourcesCuves = sourcesValides.filter(ds=>ds.id.startsWith("cuve_"));
      if(sourcesCuves.length>0) {
        setCuvesCuverie(prev=>prev.map(c=>{
          const ds = sourcesCuves.find(ds=>ds.id.replace("cuve_","")===c.id);
          if(ds) {
            const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-((parseFloat(ds.volume)||0)/100));
            fbSave("cuvesCuverie", c.id, updated);
            return updated;
          }
          return c;
        }));
      }
      // Un mouvement par source pour tracabilite
      const mvtsDistillerie = sourcesValides.map((ds,i)=>{
        const isCuve = ds.id.startsWith("cuve_");
        const nomSource = isCuve ? (cuvesCuverie.find(c=>c.id===ds.id.replace("cuve_",""))?.nom||ds.id) : ds.id;
        return {
          id:(Date.now()+i).toString(),
          type:"distillerie",
          date:mvtForm.date,
          operateur:mvtForm.operateur,
          futSource:isCuve?[]:[ds.id],
          futDest:"",
          volume:ds.volume,
          notes:`Envoi distillerie depuis ${nomSource}${mvtForm.notes?" - "+mvtForm.notes:""}`,
          timestamp:new Date().toISOString()
        };
      });
      setMouvements(prev=>[...mvtsDistillerie,...prev]);
      mvtsDistillerie.forEach(m=>saveMouvement(m));
    } else if(!["assemblage","soutirage","ecoulage"].includes(mvtForm.type) && (mvtForm.futSource||[]).length>1) {
      // Ajout de produit, bâtonnage, vidange… sur plusieurs fûts : un mouvement par fût (historique propre à chaque fût),
      // reliés par un identifiant de groupe pour pouvoir les afficher / supprimer ensemble.
      const groupeId = `grp_${Date.now()}`;
      const nb = mvtForm.futSource.length;
      const mvts = mvtForm.futSource.map((futId,i)=>{
        // Volume du fût au moment du mouvement (avant mise à jour)
        const volumeFut = futId.startsWith("cuve_")
          ? Math.round((parseFloat(cuvesCuverie.find(c=>c.id===futId.replace("cuve_",""))?.contenuActuelHL)||0)*100)
          : (tonneaux.find(t=>t.id===futId)?.contenuActuel||0);
        return {
          id:(Date.now()+i).toString(),
          ...mvtForm,
          futSource:[futId],
          ...(mvtForm.type==="vidange"?{volume:String(volumeFut)}:{}),
          volumeFut:String(volumeFut),
          quantiteProduit: mvtForm.type==="ajout_produit" ? quantiteProduitPourVolume(mvtForm.dosage, volumeFut) : "",
          groupeId, nbFutsGroupe:nb,
          timestamp:new Date().toISOString()
        };
      });
      setMouvements(prev=>[...mvts,...prev]);
      mvts.forEach(m=>saveMouvement(m));
    } else {
      const newMvt = {id:Date.now().toString(),...mvtForm,timestamp:new Date().toISOString()};
      setMouvements(prev=>[newMvt,...prev]);
      saveMouvement(newMvt);
    }

    setMvtForm({type:"ouillage",date:new Date().toISOString().slice(0,16),operateur:"",futSource:[],futDest:"",volume:"",notes:"",produit:"",dosage:"",numeroLot:""});
    setShowMvtForm(false);
  };

  // Submit dégustation (multi-dégustateurs en une fois)
  const submitDegustation = () => {
    if(!degForm.futId) return alert("Sélectionner un fût.");
    if(!degForm.session) return alert("Nom de session requis (ex. Avril 2026).");
    const lignesRemplies = degForm.lignes.filter(l=>l.noteG!==""||l.commentaire!=="");
    if(lignesRemplies.length===0) return alert("Saisir au moins une note.");
    const nouvelles = lignesRemplies.map((l,i)=>({
      id: `d_${Date.now()}_${i}`,
      futId: degForm.futId,
      ...snapshotVin(tonneaux.find(t=>t.id===degForm.futId)),
      session: degForm.session,
      date: degForm.date,
      degustateur: l.degustateur,
      boise:   l.boise   !==""?parseFloat(l.boise):null,
      longueur:l.longueur!==""?parseFloat(l.longueur):null,
      noteG:   l.noteG   !==""?parseFloat(l.noteG):null,
      commentaire: l.commentaire,
    }));
    setDegustations(prev=>[...prev,...nouvelles]);
    nouvelles.forEach(d=>saveDegustation(d));
    setDegForm({futId:"",session:"",date:new Date().toISOString().slice(0,10),lignes:degustateurs.filter(d=>d.actif).map(d=>({degustateur:d.nom,boise:"",longueur:"",noteG:"",commentaire:""}))});
    setShowDegForm(false);
  };

  // Import CSV des notes existantes
  const handleImport = () => {
    setImportMsg("");
    const lines = importText.trim().split("\n").filter(l=>l.trim());
    if(lines.length<2){setImportMsg("X Format invalide. Vérifiez le fichier."); return;}
    // Garde-fou : empecher d'importer l'exemple du formulaire tel quel (colle sans etre remplace)
    const exempleBrut = "fut_id;session;date;degustateur;boise;longueur;note_g;commentaire\n23.28;Avril 2026;2026-04-15;Flavien;1;1.5;3;Nez grillé net droit\n23.28;Avril 2026;2026-04-15;Sébastien;1.5;2.5;4.5;Equilibré fruit/bois";
    if(importText.trim()===exempleBrut.trim() || lines.some(l=>l.includes("Nez grillé net droit")||l.includes("Equilibré fruit/bois"))){
      setImportMsg("X Il s'agit du texte d'exemple, pas de vos données. Remplacez-le par votre vrai fichier avant d'importer.");
      return;
    }
    const header = lines[0].split(";").map(h=>h.trim().toLowerCase());
    const required = ["fut_id","session","degustateur","note_g"];
    const missing = required.filter(r=>!header.includes(r));
    if(missing.length>0){setImportMsg(`X Colonnes manquantes : ${missing.join(", ")}`); return;}
    const idx = (col) => header.indexOf(col);
    const nouvelles = [];
    for(let i=1;i<lines.length;i++){
      const cols = lines[i].split(";").map(c=>c.trim());
      const futId = cols[idx("fut_id")];
      if(!futId) continue;
      nouvelles.push({
        id:`imp_${Date.now()}_${i}`,
        futId,
        session: cols[idx("session")]||"",
        date:    cols[idx("date")]||"",
        degustateur: cols[idx("degustateur")]||"",
        boise:   cols[idx("boise")]   !==""&&cols[idx("boise")]   !==undefined ? parseFloat(cols[idx("boise")]) : null,
        longueur:cols[idx("longueur")]!==""&&cols[idx("longueur")]!==undefined ? parseFloat(cols[idx("longueur")]) : null,
        noteG:   cols[idx("note_g")] !==""&&cols[idx("note_g")] !==undefined  ? parseFloat(cols[idx("note_g")]) : null,
        commentaire: cols[idx("commentaire")]||"",
      });
    }
    if(nouvelles.length===0){setImportMsg("X Aucune ligne valide trouvée."); return;}
    setDegustations(prev=>[...prev,...nouvelles]);
    setImportMsg(`OK ${nouvelles.length} notes importées avec succès !`);
    setImportText("");
  };

  // Styles
  const s = {
    app:      { fontFamily:"'Lora','Georgia',serif", minHeight:"100vh", background:"#f0e9d6", color:"#1a1205" },
    nav:      { display:"flex", alignItems:"center", borderBottom:"2px solid #c8a850", padding:"0 28px", background:"#fffdf7", boxShadow:"0 1px 0 #d4c4a0" },
    brand:    { fontFamily:"'Playfair Display',Georgia,serif", fontSize:"clamp(14px,2vw,19px)", fontWeight:700, color:"#2C3E50", padding:"12px 16px 12px 0", marginRight:"12px", borderRight:"1px solid #d4c4a0", letterSpacing:"0.01em", whiteSpace:"nowrap" },
    navBtn:   (a)=>({ padding:"13px 14px", fontSize:"12px", letterSpacing:"0.09em", textTransform:"uppercase", cursor:"pointer", color:a?"#2C3E50":"#9a8c78", background:"none", border:"none", borderBottom:a?"2px solid #b8860b":"2px solid transparent", fontFamily:"'IBM Plex Mono',monospace", fontWeight:a?600:400, transition:"color 0.15s" }),
    main:     { padding:"clamp(12px, 3vw, 28px) clamp(12px, 3vw, 32px)" },
    card:     { background:"#fffdf7", border:"1px solid #d4c4a0", borderRadius:"10px", padding:"18px 22px", boxShadow:"0 1px 3px rgba(139,105,20,0.06)" },
    cardSm:   { background:"#fffdf7", border:"1px solid #cfc0a0", borderRadius:"8px", padding:"12px 14px", boxShadow:"0 1px 2px rgba(139,105,20,0.05)" },
    btn:      { background:"#8B7355", color:"#1a1208", border:"none", borderRadius:"6px", padding:"8px 18px", fontSize:"12px", fontWeight:700, letterSpacing:"0.06em", textTransform:"uppercase", cursor:"pointer", fontFamily:"'IBM Plex Mono',monospace", boxShadow:"0 1px 3px rgba(139,105,20,0.25)", transition:"background 0.15s" },
    btnSm:    { background:"#8B7355", color:"#1a1208", border:"none", borderRadius:"5px", padding:"5px 11px", fontSize:"11px", fontWeight:700, cursor:"pointer", fontFamily:"'IBM Plex Mono',monospace", letterSpacing:"0.04em" },
    ghost:    { background:"none", color:"#5a4a30", border:"1px solid #c8b894", borderRadius:"6px", padding:"6px 13px", fontSize:"12px", cursor:"pointer", fontFamily:"'IBM Plex Mono',monospace", transition:"background 0.12s" },
    ghostSm:  { background:"none", color:"#6a5838", border:"1px solid #ccbe9a", borderRadius:"5px", padding:"4px 9px", fontSize:"11px", cursor:"pointer", fontFamily:"'IBM Plex Mono',monospace" },
    lbl:      { fontSize:"10px", letterSpacing:"0.12em", textTransform:"uppercase", color:"#7a6840", marginBottom:"5px", display:"block", fontFamily:"'IBM Plex Mono',monospace" },
    inp:      { background:"#F8F6F2", border:"1px solid #c8b894", borderRadius:"6px", padding:"8px 11px", fontSize:"13px", color:"#1a1205", width:"100%", fontFamily:"'Lora',serif", boxSizing:"border-box", outline:"none" },
    sel:      { background:"#F8F6F2", border:"1px solid #c8b894", borderRadius:"6px", padding:"8px 11px", fontSize:"13px", color:"#1a1205", width:"100%", fontFamily:"'Lora',serif", boxSizing:"border-box" },
    tag:      (c)=>({ display:"inline-flex", alignItems:"center", background:c+"18", color:c, border:`1px solid ${c}55`, borderRadius:"4px", padding:"2px 8px", fontSize:"10px", fontWeight:700, letterSpacing:"0.05em", fontFamily:"'IBM Plex Mono',monospace" }),
    tabBtn:   (a)=>({ padding:"9px 16px", fontSize:"11px", letterSpacing:"0.07em", textTransform:"uppercase", cursor:"pointer", color:a?"#2C3E50":"#7a6840", background:a?"#F8F6F2":"none", border:"none", borderBottom:a?"2px solid #b8860b":"2px solid transparent", fontFamily:"'IBM Plex Mono',monospace", fontWeight:a?600:400 }),
    modal:    { position:"fixed", inset:0, background:"rgba(30,20,5,0.78)", display:"flex", alignItems:"center", justifyContent:"center", zIndex:1000, backdropFilter:"blur(2px)" },
    modalBox: { background:"#fffdf7", border:"1px solid #cfc0a0", borderRadius:"12px", padding:"30px", width:"640px", maxHeight:"92vh", overflowY:"auto", boxShadow:"0 8px 32px rgba(44,36,22,0.18)" },
  };

  const filteredTonneaux = tonneaux.filter(t=>{
    if(filterAppellation && t.appellation!==filterAppellation) return false;
    if(filterDenom && t.denomination!==filterDenom) return false;
    if(filterStatut==="actif" && t.statut==="vide") return false;
    if(filterStatut==="vide" && t.statut!=="vide") return false;
    if(filterStatut==="surveillance" && t.statut!=="surveillance") return false;
    if(searchFut && !t.id.toLowerCase().includes(searchFut.toLowerCase()) && !t.denomination.toLowerCase().includes(searchFut.toLowerCase())) return false;
    return true;
  });
  const filteredMouvements = [...mouvements].sort((a,b)=>new Date(b.date)-new Date(a.date)).filter(m=>{
    if(filterMvtAnnee && m.date?.slice(0,4)!==filterMvtAnnee) return false;
    if(filterMvtType && m.type!==filterMvtType) return false;
    if(filterOp && m.operateur!==filterOp) return false;
    if(filterFut && !m.futSource?.includes(filterFut) && m.futDest!==filterFut) return false;
    return true;
  });

  const totalVin = tonneaux.reduce((s,t)=>s+t.contenuActuel,0);
  const totalCap = tonneaux.reduce((s,t)=>s+t.volume,0);

  // -- COMPOSANTS ------------------------------------------------------------

  // -- Factures de produits oenologiques (Vendanges / Tirages / Mouvements) --
  // Stockées dans la collection "pdfDocs" avec categorie = "oeno_<onglet>" et campagne = année.
  // annee vide ("Toutes") : on affiche tous les documents de l'onglet et un ajout va dans l'année en cours.
  const TYPES_DOC_OENO = {
    facture:        {court:"Facture / BL",   icon:"🧾", bg:"#E8E0D0", col:"#7a5200"},
    certificat_bio: {court:"Certificat bio", icon:"🌿", bg:"#d4edc0", col:"#2d6a00"},
    fiche_technique:{court:"Fiche technique",icon:"📋", bg:"#ece6f7", col:"#533AB7"},
  };
  const renderFacturesOeno = (onglet, annee, verrouille=false) => {
    const categorie = "oeno_"+onglet;
    if(categorie) return <LienJustificatifs cats={[categorie]} campagne={annee} titre="Produits œnologiques : factures, certificats bio, fiches techniques"/>;
    const anneeAjout = annee || new Date().getFullYear().toString();
    const filtreType = filtreTypeOeno[onglet]||"tous";
    const docsAnnee = pdfDocs.filter(p=>p.categorie===categorie && (!annee || p.campagne===String(annee)));
    const docs = docsAnnee
      .filter(p=>filtreType==="tous" || (p.typeDoc||"facture")===filtreType)
      .sort((a,b)=>(b.dateFacture||b.dateUpload||"").localeCompare(a.dateFacture||a.dateUpload||""));
    const fournisseursConnus = [...new Set(pdfDocs.map(p=>(p.fournisseur||"").trim()).filter(Boolean))].sort();
    const formOuvert = oenoForm && oenoForm.onglet===onglet;
    const valider = () => {
      if(!oenoForm?.file) return alert("Choisissez un fichier PDF.");
      if(oenoForm.typeDoc!=="fiche_technique" && !oenoForm.fournisseur.trim()) return alert("Indiquez le fournisseur.");
      uploadPdf(oenoForm.file, anneeAjout, oenoForm.nom.trim()||oenoForm.file.name.replace(/\.pdf$/i,""), categorie,
        {typeDoc:oenoForm.typeDoc, fournisseur:oenoForm.fournisseur, dateValidite:oenoForm.typeDoc==="certificat_bio"?oenoForm.dateValidite:"",
         dateFacture:oenoForm.typeDoc==="facture"?(oenoForm.dateFacture||""):"", produits:(oenoForm.produits||"").trim()});
      setOenoForm(null);
    };
    return (
      <div style={{...s.card,marginTop:"16px"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px",flexWrap:"wrap",gap:"8px"}}>
          <div>
            <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Produits œnologiques : factures, certificats, fiches techniques</div>
            <div style={{fontSize:"11px",color:"#9a8870"}}>{annee?`Année ${annee}`:"Toutes les années"} · {docsAnnee.length} document(s)</div>
          </div>
          {!verrouille && !formOuvert && (
            <label style={{...s.btnSm,cursor:"pointer",display:"flex",alignItems:"center",gap:"5px"}}>
              {uploadingPdf?"Chargement...":"+ Ajouter un document (PDF)"}
              <input type="file" accept=".pdf" style={{display:"none"}} onChange={e=>{
                const file=e.target.files[0];
                if(file) setOenoForm({onglet, file, typeDoc:filtreType!=="tous"?filtreType:"facture", nom:file.name.replace(/\.pdf$/i,""), fournisseur:"", dateFacture:"", produits:"", dateValidite:""});
                e.target.value="";
              }}/>
            </label>
          )}
        </div>

        {formOuvert && (
          <div style={{background:"#F8F6F2",border:"0.5px solid #d4c4a0",borderRadius:"6px",padding:"12px",marginBottom:"12px"}}>
            <div style={{fontSize:"11px",color:"#9a8870",marginBottom:"8px"}}>Fichier : <b style={{color:"#2C3E50"}}>{oenoForm.file?.name}</b> → rangé dans l'année <b style={{color:"#2C3E50"}}>{anneeAjout}</b></div>
            <div style={{display:"flex",gap:"6px",marginBottom:"10px",flexWrap:"wrap"}}>
              {Object.entries(TYPES_DOC_OENO).map(([k,t])=>(
                <button key={k} onClick={()=>setOenoForm(f=>({...f,typeDoc:k}))}
                  style={{padding:"6px 12px",borderRadius:"5px",cursor:"pointer",fontSize:"12px",
                    border:`1px solid ${oenoForm.typeDoc===k?t.col:"#d4c4a0"}`,background:oenoForm.typeDoc===k?t.bg:"transparent",color:oenoForm.typeDoc===k?t.col:"#7a6840",fontWeight:oenoForm.typeDoc===k?500:400}}>
                  {t.icon} {t.court}
                </button>
              ))}
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(200px,1fr))",gap:"10px"}}>
              <div>
                <div style={s.lbl}>Nom du document</div>
                <input style={s.inp} value={oenoForm.nom} onChange={e=>setOenoForm(f=>({...f,nom:e.target.value}))} placeholder={oenoForm.typeDoc==="fiche_technique"?"ex : Fiche technique Lalvin EC1118":oenoForm.typeDoc==="certificat_bio"?"ex : Certificat bio Laffort 2026":"ex : Facture n°1234"}/>
              </div>
              <div>
                <div style={s.lbl}>Fournisseur{oenoForm.typeDoc!=="fiche_technique"?" *":""}</div>
                <input style={s.inp} list={"fournisseurs-oeno-"+onglet} value={oenoForm.fournisseur} onChange={e=>setOenoForm(f=>({...f,fournisseur:e.target.value}))} placeholder="ex : Laffort, IOC, Martin Vialatte…"/>
                <datalist id={"fournisseurs-oeno-"+onglet}>{fournisseursConnus.map(f=><option key={f} value={f}/>)}</datalist>
              </div>
              {oenoForm.typeDoc==="fiche_technique" ? null : oenoForm.typeDoc==="facture" ? (
                <div>
                  <div style={s.lbl}>Date de la facture</div>
                  <input type="date" style={s.inp} value={oenoForm.dateFacture} onChange={e=>setOenoForm(f=>({...f,dateFacture:e.target.value}))}/>
                </div>
              ) : (
                <div>
                  <div style={s.lbl}>Valide jusqu'au</div>
                  <input type="date" style={s.inp} value={oenoForm.dateValidite} onChange={e=>setOenoForm(f=>({...f,dateValidite:e.target.value}))}/>
                </div>
              )}
              <div>
                <div style={s.lbl}>Produits concernés</div>
                <input style={s.inp} value={oenoForm.produits} onChange={e=>setOenoForm(f=>({...f,produits:e.target.value}))} placeholder="ex : levures, liqueur de tirage, SO2…"/>
              </div>
            </div>
            <div style={{display:"flex",gap:"8px",marginTop:"12px",justifyContent:"flex-end"}}>
              <button style={s.ghostSm} onClick={()=>setOenoForm(null)}>Annuler</button>
              <button style={s.btnSm} onClick={valider}>Enregistrer</button>
            </div>
          </div>
        )}

        <div style={{display:"flex",borderBottom:"0.5px solid #d4c4a0",marginBottom:"10px",flexWrap:"wrap"}}>
          {[["tous","Tous",docsAnnee.length],...Object.entries(TYPES_DOC_OENO).map(([k,t])=>[k,`${t.icon} ${t.court}`,docsAnnee.filter(p=>(p.typeDoc||"facture")===k).length])].map(([k,lbl,n])=>(
            <button key={k} onClick={()=>setFiltreTypeOeno(f=>({...f,[onglet]:k}))}
              style={{padding:"6px 12px",border:"none",borderBottom:filtreType===k?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:filtreType===k?"#2C3E50":"#9a8870",fontWeight:filtreType===k?500:400,fontSize:"12px",cursor:"pointer"}}>
              {lbl} <span style={{fontSize:"10px",color:"#9a8870"}}>({n})</span>
            </button>
          ))}
        </div>
        {docs.length===0 && !formOuvert && (
          <div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucun document{filtreType!=="tous"?` de ce type`:""} {annee?`pour ${annee}`:"enregistré"}.</div>
        )}
        <div style={{display:"grid",gap:"8px"}}>
          {docs.map(pdf=>{
            const t = TYPES_DOC_OENO[pdf.typeDoc]||TYPES_DOC_OENO.facture;
            const today = new Date().toISOString().slice(0,10);
            const expire = pdf.typeDoc==="certificat_bio" && pdf.dateValidite && pdf.dateValidite<today;
            return (
              <div key={pdf.id} style={{display:"flex",alignItems:"center",gap:"12px",padding:"10px 12px",background:"#F0EDE8",borderRadius:"6px",border:"0.5px solid #d4c4a0",flexWrap:"wrap"}}>
                <div style={{width:"32px",height:"32px",background:t.bg,borderRadius:"4px",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,fontSize:"16px"}}>{t.icon}</div>
                <div style={{flex:1,minWidth:"160px"}}>
                  <div style={{fontWeight:500,color:"#1a1205",fontSize:"13px"}}>{pdf.nom}</div>
                  <div style={{display:"flex",gap:"6px",alignItems:"center",flexWrap:"wrap",marginTop:"3px"}}>
                    <span style={{background:t.bg,color:t.col,borderRadius:"3px",padding:"0 6px",fontSize:"10px",fontFamily:"monospace"}}>{t.court}</span>
                    {pdf.fournisseur&&<span style={{fontSize:"11px",color:"#2C3E50"}}>{pdf.fournisseur}</span>}
                    {pdf.dateFacture&&<span style={{fontSize:"11px",color:"#6a5838"}}>du {fmt(pdf.dateFacture)}</span>}
                    {pdf.typeDoc==="certificat_bio"&&pdf.dateValidite&&<span style={{background:expire?"#fdd0d0":"#d4edc0",color:expire?"#cc2222":"#2d6a00",borderRadius:"3px",padding:"0 6px",fontSize:"10px"}}>{expire?"Expiré le ":"Valide jusqu'au "}{fmt(pdf.dateValidite)}</span>}
                    {!annee&&<span style={{fontSize:"10px",color:"#9a8870"}}>({pdf.campagne})</span>}
                  </div>
                  {pdf.produits&&<div style={{fontSize:"11px",color:"#7a6840",fontStyle:"italic",marginTop:"2px"}}>{pdf.produits}</div>}
                </div>
                <button style={s.btnSm} onClick={()=>openPdf(pdf)}>Ouvrir</button>
                {!verrouille&&(
                  <div style={{display:"flex",gap:"4px"}}>
                    <button style={s.ghostSm} onClick={()=>{
                      const n=window.prompt("Nom du document :", pdf.nom); if(n===null) return;
                      const f=window.prompt("Fournisseur :", pdf.fournisseur||""); if(f===null) return;
                      const pr=window.prompt("Produits concernés :", pdf.produits||""); if(pr===null) return;
                      const updated={...pdf,nom:n.trim()||pdf.nom,fournisseur:f.trim(),produits:pr.trim()};
                      setPdfDocs(prev=>prev.map(p=>p.id===pdf.id?updated:p));
                      fbSave("pdfDocs",pdf.id,updated);
                    }}>Modifier</button>
                    <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>deletePdf(pdf)}>Sup.</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  // Ligne produit commune aux tableaux Traitements / Biodynamie / Amendements :
  // pastille de couleur + nom | dose par hectare mise en avant | quantité totale appliquée
  const COUL_PRODUIT = {
    cuivre:     {bg:"#f3ead8",fg:"#7a5200",pt:"#b8860b"},
    soufre:     {bg:"#e6f0fb",fg:"#185FA5",pt:"#185FA5"},
    biodynamie: {bg:"#d4edc0",fg:"#2d6a00",pt:"#2d6a00"},
    amendement: {bg:"#efe6da",fg:"#6b3a00",pt:"#a0622d"},
    autre:      {bg:"#eef4ea",fg:"#2d6a00",pt:"#2d6a00"},
  };
  const renderLigneProduit = (key, nom, coul, dose, total, titrePastille="") => (
    <React.Fragment key={key}>
      <span style={{display:"flex",alignItems:"center",gap:"6px",fontSize:"12px",color:"#1a1205",fontWeight:500}}>
        <span style={{width:"7px",height:"7px",borderRadius:"50%",background:coul.pt,flexShrink:0}} title={titrePastille}/>
        {nom||"-"}
      </span>
      <span style={{background:dose?coul.bg:"#fdd0d0",color:dose?coul.fg:"#cc2222",borderRadius:"4px",padding:"2px 8px",fontSize:"12px",fontWeight:600,fontFamily:"monospace",whiteSpace:"nowrap",textAlign:"right"}}>
        {dose||"dose ?"}
      </span>
      <span style={{fontSize:"11px",color:"#6a5838",fontFamily:"monospace",whiteSpace:"nowrap",textAlign:"right"}} title="Quantité totale appliquée">
        {total?`= ${total}`:""}
      </span>
    </React.Fragment>
  );
  const GRILLE_PRODUITS = {display:"grid",gridTemplateColumns:"minmax(110px,1fr) auto auto",columnGap:"10px",rowGap:"4px",alignItems:"center"};
  const surfaceTxt = (v) => /^[0-9]+([.,][0-9]+)?$/.test(String(v||"").trim()) ? `${v} ha` : (v||"-");
  // Amendement : la quantité saisie est le total épandu (unité du produit en stock, kg par défaut) -> dose/ha = total / surface
  const fmtNb = (n) => String(Math.round(n*100)/100).replace(".",",");
  const doseAmendement = (a) => {
    const txt = String(a.quantite||"").trim();
    const q = parseFloat(txt.replace(",",".").replace(/[^0-9.]/g,""));
    const uTxt = (txt.match(/[a-zA-Z³]+/)||[])[0];
    const unite = uTxt || findStockProd(a.produit)?.unite || "kg";
    const surf = parseFloat(String(a.surface||"").replace(",","."));
    if(!(q>0)) return {dose:"", total:""};
    return { dose: surf>0 ? `${fmtNb(q/surf)} ${unite}/ha` : "", total: `${fmtNb(q)} ${unite}` };
  };

  const telechargerDossierAuditBio = async () => {
    if(!auditDebut || !auditFin) return alert("Choisissez une date de début et une date de fin.");
    if(auditDebut > auditFin) return alert("La date de début doit être avant la date de fin.");
    setAuditEnCours(true); setAuditResultat(null);
    try {
      const [{default: JSZip}, {jsPDF}, autoTableMod] = await Promise.all([import("jszip"), import("jspdf"), import("jspdf-autotable")]);
      const autoTable = autoTableMod.default || autoTableMod.autoTable;
      const res = await construireDossierAuditBio(
        {traitements, biodynamies, amendements, vendanges, mouvements, assemblages, tirages, pdfDocs, pdfFactures, parcelles, cuvesCuverie, stockProduits, apportsParcelles, surfacesExploitees, analyses},
        auditDebut, auditFin, {JSZip, jsPDF, autoTable});
      const url = URL.createObjectURL(res.blob);
      const a = document.createElement("a"); a.href = url; a.download = res.nomFichier; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(()=>URL.revokeObjectURL(url), 5000);
      setAuditResultat({alertes:res.alertes, total:res.sommaire.reduce((s,r)=>s+(Number(r[2])||0),0)});
    } catch(err) {
      console.error(err);
      alert("Le dossier d'audit n'a pas pu être créé : "+(err?.message||err));
    }
    setAuditEnCours(false);
  };

  const FutCard = ({t}) => {
    const p=pct(t); const ng=avgNoteG(t.id); const hasNotes=notesForFut(t.id).length>0;
    const apc = getApc(t.appellation);
    const borderCol = t.statut==="surveillance" ? "#854F0B88" : apc.border;
    const barCol    = t.statut==="surveillance" ? "#c47800"   : apc.color;
    return (
      <div style={{...s.cardSm,position:"relative",overflow:"hidden", borderColor:borderCol, borderWidth:t.statut==="surveillance"?"2px":"1px", background:t.statut==="surveillance"?"#fff8e8":apc.bg||"#1a1a1c"}}>
        <div style={{position:"absolute",bottom:0,left:0,width:`${p}%`,height:"2px",background:barCol}}/>
        <div style={{position:"absolute",top:0,left:0,width:"3px",height:"100%",background:apc.color,opacity:0.7}}/>
        {/* actions top-right */}
        <div style={{position:"absolute",top:"4px",right:"4px",display:"flex",gap:"2px",opacity:0,transition:"opacity 0.15s"}} className="fut-actions">
          <button title="Modifier" style={{background:"#2a2a2c",border:"none",borderRadius:"3px",padding:"3px 5px",cursor:"pointer",color:"#5a4a30",fontSize:"11px"}}
            onClick={e=>{e.stopPropagation();openEditFut(selectedT);}}>
            <i className="ti ti-pencil"/>
          </button>
          <button title="Supprimer" style={{background:"#fdd0d0",border:"none",borderRadius:"3px",padding:"3px 5px",cursor:"pointer",color:"#cc2222",fontSize:"11px"}}
            onClick={e=>{e.stopPropagation();deleteFut(selectedT.id);}}>
            <i className="ti ti-trash"/>
          </button>
        </div>
        <div style={{cursor:"pointer"}} onClick={()=>{setSelectedFut(t.id);setView("fiche");setFicheTab("historique");}}>
          {t.statut==="surveillance"&&<div style={{fontSize:"9px",background:"#c47800",color:"#fff",padding:"1px 6px",marginBottom:"3px",borderRadius:"3px",display:"inline-block",fontWeight:600,letterSpacing:"0.05em"}}>SURVEILLANCE</div>}
          <div style={{fontSize:"13px",fontWeight:600,color:"#1a1205",marginBottom:"1px",paddingLeft:"6px"}}>{t.id}</div>
          <div style={{fontSize:"10px",color:"#6a5838",marginBottom:"2px",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",paddingLeft:"6px"}}>{t.denomination}</div>
          {cepageDuFut(t)&&<div style={{fontSize:"9px",color:"#9a8870",paddingLeft:"6px",marginBottom:"2px",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{cepageDuFut(t)}</div>}
          {t.certif==="BIO"&&t.statut!=="vide"&&<div style={{paddingLeft:"6px",marginBottom:"4px"}}><span style={{fontSize:"10px",background:"#2d6a00",color:"#fff",borderRadius:"3px",padding:"1px 6px",fontWeight:600}}>🌿 BIO</span></div>}
          {t.marc&&(
            <div style={{paddingLeft:"6px",marginBottom:"4px"}}>
              {String(t.marc).split(" + ").map((m,i)=>(
                <span key={i} style={{fontSize:"9px",background:"#2C3E50",color:"#fff",borderRadius:"3px",padding:"1px 4px",fontWeight:600,marginRight:"3px"}}>M{m.trim()}</span>
              ))}
            </div>
          )}
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",paddingLeft:"6px"}}>
            <span style={{fontSize:"10px",color:"#7a6840"}}>{t.marc?"Marc "+t.marc+" · ":""}{t.millesime||"-"} · {t.volume}L</span>
            <div style={{display:"flex",alignItems:"center",gap:"5px"}}>
              {hasNotes && t.statut!=="vide" && <span style={{fontSize:"10px",color:apc.color,fontWeight:600}} title="Note du vin actuel">{ng?.toFixed(1)}*</span>}
              {(()=>{ const nm=noteMoyenneFut(t.id); return nm ? <span title={`Moyennes du fût (${nm.nbCampagnes} campagne(s)) — Note G ${nm.moy.toFixed(2)}${rangsPalmares[t.id]?.moy?` (${rangsPalmares[t.id].moy.rang}e/${rangsPalmares[t.id].moy.total})`:""} · Boisé ${nm.boise!=null?nm.boise.toFixed(2):"-"} · Longueur ${nm.longueur!=null?nm.longueur.toFixed(2):"-"}`} style={{fontSize:"9px",background:"#fff",border:`1px solid ${couleurNote(nm.moy)}`,color:couleurNote(nm.moy),borderRadius:"8px",padding:"0 5px",fontWeight:700,fontFamily:"monospace"}}>Ø{nm.moy.toFixed(1)}</span> : null; })()}

              {(parseFloat(t.volumeRI)||0)>0&&<span style={{fontSize:"9px",background:t.appellation==="ri"?"#1a7a40":"#8B0000",color:"#fff",fontFamily:"monospace",borderRadius:"3px",padding:"1px 4px",marginRight:"3px",fontWeight:600}}>{t.appellation==="ri"?"AOC":"RI"}</span>}
              <span style={{fontSize:"11px",fontWeight:600,color:p<20?"#cc2222":p>90?"#1a7a40":apc.color}}>{t.contenuActuel}L</span>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const getSrcDestLabel = (id) => {
    if(!id) return null;
    if(id.startsWith("cuve_")) {
      const c = cuvesCuverie.find(c=>c.id===id.replace("cuve_",""));
      return c ? {id, nomAffiche:c.nom, suffixe:" (cuve)", isCuve:true} : null;
    }
    const f = getTonneau(id);
    return f ? {id:f.id, nomAffiche:f.id, suffixe:" ("+(f.denomination||"-")+")", isCuve:false} : null;
  };
  const MvtRow = ({m}) => {
    const srcs=(m.futSource||[]).map(getSrcDestLabel).filter(Boolean);
    const dest=m.futDest?getSrcDestLabel(m.futDest):null;
    return (
      <div style={{borderBottom:"1px solid #d0c4a0",padding:"10px 4px",display:"grid",gridTemplateColumns:"120px 1fr 1fr 70px 70px",gap:"10px",fontSize:"12px",alignItems:"start"}}>
        <div>
          <div style={{...s.tag(typeColor(m.type)),marginBottom:"4px"}}>{typeLabel(m.type)}</div>
          <div style={{color:"#8a7248",fontSize:"10px",marginTop:"3px"}}>{fmtDate(m.timestamp)}</div>
        </div>
        <div>
          {srcs.length>0&&<div style={{marginBottom:"3px"}}><span style={{color:"#8a7248",marginRight:"4px"}}>De :</span>{srcs.map(f=><span key={f.id} style={{color:"#8B7355",marginRight:"6px",cursor:f.isCuve?"default":"pointer",textDecoration:f.isCuve?"none":"underline"}} onClick={()=>{if(!f.isCuve){setSelectedFut(f.id);setView("fiche");setFicheTab("historique");}}}>{f.nomAffiche}<span style={{color:"#7a6840",textDecoration:"none"}}>{f.suffixe}</span></span>)}</div>}
          {dest&&<div><span style={{color:"#8a7248",marginRight:"4px"}}>Vers :</span><span style={{color:"#8B7355",cursor:dest.isCuve?"default":"pointer",textDecoration:dest.isCuve?"none":"underline"}} onClick={()=>{if(!dest.isCuve){setSelectedFut(dest.id);setView("fiche");setFicheTab("historique");}}}>{dest.nomAffiche}<span style={{color:"#7a6840",textDecoration:"none"}}>{dest.suffixe}</span></span></div>}
          {m.type==="entonnage"&&(()=>{
            const cuveSrc = cuvesCuverie.find(c=>c.id===m.entonnageCuveId);
            // Find vendange from notes
            const marcMatch = m.notes&&m.notes.match(/Marc (\d+)/);
            const marcNum = marcMatch?marcMatch[1]:null;
            const vendangeSrc = marcNum ? vendanges.find(v=>String(v.numeroMarc)===String(marcNum)) : null;
            return (
              <div style={{marginTop:"2px"}}>
                {cuveSrc&&<div style={{color:"#6a5838"}}>De : <strong style={{color:"#2C3E50"}}>{cuveSrc.nom}</strong></div>}
                {marcNum&&<div style={{color:"#6a5838"}}>Marc : <span style={{color:"#2d6a00",cursor:"pointer",textDecoration:"underline",fontWeight:500}} onClick={()=>{if(vendangeSrc){setView("vendanges");}}}>{marcNum}{vendangeSrc?" - "+vendangeSrc.cuveeCreee:""}</span></div>}
                <div style={{color:"#6a5838"}}>Vol : <strong style={{color:"#1a1205"}}>{m.volume?(parseInt(m.volume)/100).toFixed(2)+" HL":""}</strong></div>
              </div>
            );
          })()}
          {m.type!=="entonnage"&&(
            m.volume&&<div style={{color:"#6a5838",marginTop:"2px"}}>Vol : <strong style={{color:"#1a1205"}}>{m.volume}L</strong></div>
          )}
          {m.volumeFut&&m.type!=="vidange"&&<div style={{color:"#6a5838",marginTop:"2px"}}>Vin dans le fût : <strong style={{color:"#1a1205"}}>{m.volumeFut} L</strong>{m.quantiteProduit&&<> · produit : <strong style={{color:"#2d6a00"}}>{m.quantiteProduit}</strong></>}</div>}
          {m.produit&&<div style={{color:"#6a5838",marginTop:"2px"}}>{m.produit}{m.dosage&&` - ${m.dosage}`}{m.numeroLot&&<span style={{marginLeft:"6px",fontSize:"10px",background:"#F0EDE8",border:"1px solid #d4c4a0",borderRadius:"3px",padding:"1px 5px",color:"#2C3E50",fontFamily:"monospace"}}>Lot: {m.numeroLot}</span>}</div>}
        </div>
        <div style={{color:"#6a5838",fontStyle:"italic",fontSize:"11px"}}>{m.notes}</div>
        <div style={{color:"#8a7248",fontSize:"11px"}}>{m.operateur}</div>
        <div style={{textAlign:"right",display:"flex",flexDirection:"column",gap:"4px"}}>
          {!isMvtCampagneClosed(m.date?.slice(0,4))&&<button title="Modifier"
            style={{background:"#f5e8cc",color:"#2C3E50",border:"1px solid #d4c4a0",borderRadius:"4px",padding:"4px 7px",fontSize:"10px",cursor:"pointer",fontFamily:"monospace",fontWeight:600}}
            onClick={()=>{setEditingMvt(m);setMvtForm({...m});setShowMvtForm(true);}}>
            Modifier
          </button>}
          {!isMvtCampagneClosed(m.date?.slice(0,4))&&<button title="Annuler ce mouvement"
            style={{background:"#fce8e8",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"4px 7px",fontSize:"10px",cursor:"pointer",fontFamily:"monospace",fontWeight:600,whiteSpace:"nowrap"}}
            onClick={()=>annulerMouvement(m)}>
            Supprimer
          </button>}
          {isMvtCampagneClosed(m.date?.slice(0,4))&&<span style={{fontSize:"9px",color:"#9a8870",fontStyle:"italic"}}>Clôturé</span>}
        </div>
      </div>
    );
  };

  const DegRow = ({d}) => (
    <div style={{borderBottom:"1px solid #d0c4a0",padding:"8px 0",display:"grid",gridTemplateColumns:"100px 70px 70px 70px 1fr 64px",gap:"8px",fontSize:"12px",alignItems:"center"}}>
      <div style={{color:"#8B7355",fontWeight:600}}>{d.degustateur}{d.archivee&&<div style={{fontSize:"9px",color:"#9a8870",fontWeight:400}}>archivée</div>}</div>
      <div style={{color:d.boise>=2.5?"#c47800":"#6a5838"}}>{d.boise!=null?`B: ${d.boise}`:"-"}</div>
      <div style={{color:"#6a5838"}}>{d.longueur!=null?`L: ${d.longueur}`:"-"}</div>
      <div style={{fontWeight:600,color:d.noteG>=4?"#1a7a40":d.noteG>=3?"#8B7355":"#7a6840"}}>{d.noteG!=null?`${d.noteG}/5`:"-"}</div>
      <div style={{color:"#6a5838",fontStyle:"italic",fontSize:"11px"}}>{d.commentaire}</div>
      <div style={{display:"flex",gap:"3px",justifyContent:"flex-end"}}>
        <button title="Modifier" style={{background:"#F0EDE8",border:"1px solid #d4c4a0",borderRadius:"3px",padding:"3px 6px",cursor:"pointer",color:"#2C3E50",fontSize:"11px"}}
          onClick={()=>openEditNote(d)}>Mod.</button>
        <button title="Supprimer" style={{background:"#fce8e8",border:"1px solid #f0b4b4",borderRadius:"3px",padding:"3px 6px",cursor:"pointer",color:"#cc2222",fontSize:"11px"}}
          onClick={()=>deleteNote(d.id)}>Sup.</button>
      </div>
    </div>
  );

  // Fiche fût : la suite des vins (campagnes) du fût, du plus récent au plus ancien, avec leurs notes
  const VinsSuccessifs = ({futId}) => {
    const camps = [...campagnesDuFut(futId)].reverse();
    // Notes repliables par session (par défaut : dépliées pour le vin actuel, repliées pour les anciens vins)
    const cleSess = (c, sess) => `${futId}|${c.cle}|${sess}`;
    const estReplie = (c, sess) => { const v = notesRepliees[cleSess(c,sess)]; return v===undefined ? !c.actuelle : v; };
    const toutesSess = camps.flatMap(c=>[...new Set(c.notes.map(n=>n.session))].map(sess=>({c,sess})));
    const toutReplier = (val) => setNotesRepliees(prev=>{ const n={...prev}; toutesSess.forEach(({c,sess})=>{ n[cleSess(c,sess)]=val; }); return n; });
    const tFut = tonneaux.find(x=>x.id===futId);
    if(!camps.length || camps.every(c=>!c.notes.length && !c.debut && !c.fin && !c.actuelle))
      return <div style={{color:"#8a7248",fontSize:"13px",padding:"8px 0"}}>Aucune campagne ni note de dégustation pour ce fût.</div>;
    const coulNote = (v) => v>=4?"#1a7a40":v>=3?"#8B7355":v?"#cc6622":"#9a8870";
    return (
      <div style={{display:"grid",gap:"12px"}}>
        <div style={{fontSize:"11px",color:"#9a8870"}}>
          {toutesSess.length>0&&<span style={{float:"right",display:"inline-flex",gap:"6px"}}>
            <button type="button" style={{...s.ghostSm,fontSize:"10px",padding:"2px 8px"}} onClick={()=>toutReplier(false)}>▾ Tout déplier</button>
            <button type="button" style={{...s.ghostSm,fontSize:"10px",padding:"2px 8px"}} onClick={()=>toutReplier(true)}>▸ Tout replier</button>
          </span>}
          Une campagne = un vin dans le fût, du remplissage jusqu'à sa sortie (assemblage, tirage, soutirage ou vidange). {camps.length} campagne(s) · {camps.reduce((x,c)=>x+c.notes.length,0)} note(s){(()=>{ const nm=noteMoyenneFut(futId); return nm?<> · <b style={{color:couleurNote(nm.moy)}}>note moyenne du fût {nm.moy.toFixed(2)}/5</b></>:null; })()}.
        </div>
        {camps.map((c,i)=>{
          const sessionsC = [...new Set(c.notes.map(n=>n.session))];
          const num = camps.length - i;
          return (
            <div key={c.cle+"_"+i} style={{border:`1px solid ${c.actuelle?"#b8860b":"#e0d4bc"}`,borderLeft:`4px solid ${c.actuelle?"#b8860b":"#c8baa0"}`,borderRadius:"8px",padding:"12px 14px",background:c.actuelle?"#fffdf7":"#faf7f0"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:"10px",flexWrap:"wrap"}}>
                <div style={{minWidth:0,flex:"1 1 300px"}}>
                  <div style={{fontSize:"10px",color:"#9a8870",letterSpacing:"0.06em",textTransform:"uppercase",fontFamily:"monospace"}}>
                    Campagne {c.mill||c.vendangeDeduite||`n°${num}`}{c.actuelle&&<span style={{marginLeft:"8px",background:"#f5e8cc",color:"#7a5200",borderRadius:"3px",padding:"0 6px"}}>vin actuel</span>}
                    {!c.actuelle&&i===0&&futEstVide(tFut)&&<span style={{marginLeft:"8px",background:"#f0e6e6",color:"#9a4a4a",borderRadius:"3px",padding:"0 6px"}}>fût vide aujourd'hui</span>}
                  </div>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"16px",color:c.identifie?"#2C3E50":"#9a8870",marginTop:"2px"}}>
                    🍷 {c.nom}{c.mill&&!String(c.nom).includes(String(c.mill))?` · ${c.mill}`:""}
                  </div>
                  <div style={{fontSize:"12px",color:"#6a5838",marginTop:"4px",lineHeight:1.6}}>
                    <div><b>Entrée :</b> {c.debut?fmt(c.debut):"date inconnue"}{c.entree?` — ${c.entree}`:""}</div>
                    <div><b>Sortie :</b> {c.actuelle?<span style={{color:"#2d6a00"}}>toujours dans le fût</span>:<>{c.fin?fmt(c.fin):"date inconnue"}{c.sortie?<span style={{color:"#2d6a00"}}> — → {c.sortie}</span>:""}</>}</div>
                    {c.sortiesPartielles.length>0&&<div style={{fontSize:"11px",color:"#9a8870"}}>Sorties partielles : {c.sortiesPartielles.join(" · ")}</div>}
                  </div>
                  {c.source&&c.source!=="nom saisi"&&<div style={{fontSize:"10px",color:"#9a8870",fontStyle:"italic",marginTop:"2px"}}>nom retrouvé d'après : {c.source}</div>}
                </div>
                <div style={{display:"flex",flexDirection:"column",alignItems:"flex-end",gap:"6px"}}>
                  <div style={{display:"flex",gap:"6px"}}>
                    {[["Note G",c.ng,true],["Boisé",c.nb],["Long.",c.nl]].map(([lbl,v,main])=>(
                      <div key={lbl} style={{background:"#F0EDE8",borderRadius:"6px",padding:"4px 10px",textAlign:"center",minWidth:"54px"}}>
                        <div style={{fontSize:"9px",color:"#8a7248",textTransform:"uppercase",letterSpacing:"0.05em"}}>{lbl}</div>
                        <div style={{fontSize:main?"17px":"14px",fontWeight:700,color:main?coulNote(v):"#6a5838",fontFamily:"monospace"}}>{v!=null?v.toFixed(2):"-"}</div>
                      </div>
                    ))}
                  </div>
                  <button type="button" style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>nommerVinCampagne(futId, c)}>{(c.source==="nom saisi"||String(c.source).startsWith("fichier"))?"Renommer ce vin":"Nommer ce vin"}</button>
                </div>
              </div>
              <div style={{marginTop:"10px",borderTop:"0.5px solid #e0d4bc",paddingTop:"6px"}}>
                {c.notes.length===0
                  ? <div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Pas de dégustation pendant cette campagne.</div>
                  : sessionsC.map(sess=>{
                      const ns = c.notes.filter(n=>n.session===sess);
                      const replie = estReplie(c, sess);
                      const moyS = (()=>{ const v=ns.map(n=>n.noteG).filter(Boolean); return v.length ? v.reduce((a,b)=>a+b,0)/v.length : null; })();
                      return (
                        <div key={sess} style={{marginTop:"6px"}}>
                          <button type="button" onClick={()=>setNotesRepliees(prev=>({...prev,[cleSess(c,sess)]:!replie}))} title={replie?"Afficher les notes et commentaires":"Replier les notes et commentaires"}
                            style={{display:"flex",alignItems:"center",gap:"6px",width:"100%",background:"none",border:"none",padding:"3px 0",cursor:"pointer",textAlign:"left",fontSize:"11px",color:"#7a5200",fontWeight:600}}>
                            <span style={{display:"inline-block",width:"12px",fontSize:"10px",color:"#8B7355",transition:"transform 0.15s",transform:replie?"rotate(-90deg)":"none"}}>▾</span>
                            {sess} <span style={{color:"#9a8870",fontWeight:400}}>· {fmt(ns[0]?.date)} · {ns.length} note(s){moyS!=null?<> · moyenne <b style={{color:coulNote(moyS)}}>{moyS.toFixed(2)}</b></>:null}</span>
                          </button>
                          {!replie && ns.map(d=><DegRow key={d.id} d={d}/>)}
                        </div>
                      );
                    })}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const needsSource = ["soutirage","ecoulage","perte","vidange","batonnage","assemblage"].includes(mvtForm.type);
  const needsDest   = ["soutirage","remplissage"].includes(mvtForm.type);
  const needsVol    = ["soutirage","ecoulage","perte","remplissage"].includes(mvtForm.type);

  const selectedT   = selectedFut ? getTonneau(selectedFut) : null;
  const groupeActif = groupeDeVue(view);
  const [fbErreur, setFbErreur] = useState("");   // message si la base Firebase n'a pas pu être lue
  // Désarchivage automatique des notes archivées avec l'ancienne fonction « Archiver une période »
  const desarchivageFait = React.useRef(false);
  useEffect(()=>{
    if(!firebaseLoaded || desarchivageFait.current) return;
    const arch = degustations.filter(d=>d.archivee);
    if(!arch.length) return;
    desarchivageFait.current = true;
    const maj = arch.map(d=>{ const {archiveeLe, ...r} = d; return {...r, archivee:false}; });
    const ids = new Set(maj.map(d=>d.id));
    setDegustations(prev=>prev.map(d=>ids.has(d.id)?maj.find(x=>x.id===d.id):d));
    maj.forEach(d=>saveDegustation(d));
  }, [firebaseLoaded, degustations]);
  const [notesRepliees, setNotesRepliees] = useState({});   // fiche fût : sessions de dégustation repliées / dépliées
  const [menuOuvert, setMenuOuvert] = useState(null);   // rubrique dont le menu déroulant est ouvert
  const selectedP   = selectedT ? Math.round((selectedT.contenuActuel/selectedT.volume)*100) : 0;
  const selectedMvts= selectedT ? mouvements.filter(m=>m.futSource?.includes(selectedT.id)||m.futDest===selectedT.id) : [];
  // L'archivage a été retiré (08/12/2026) : toutes les notes sont visibles
  const degVisibles = degustations;
  // Campagne d'une note = millésime du vin dégusté (et non l'année de la dégustation)
  const campagneDeDeg = (d) => { const c = campagneDeNote(d); return String(c?.mill || c?.vendangeDeduite || campagneAnneeDe(d.date) || "?"); };
  const anneesDeg = [...new Set(degVisibles.map(campagneDeDeg))].sort().reverse();
  const anneeDegEff = anneesDeg.includes(filterDegAnnee) ? filterDegAnnee : (anneesDeg.find(y=>y!=="?") || anneesDeg[0] || "");
  const futsAvecNotes = tonneaux.filter(t=>notesForFut(t.id).length>0);
  const cuveeOptions  = [...new Set(futsAvecNotes.map(t=>t.denomination))].sort();
  const fabricOptions = [...new Set(futsAvecNotes.map(t=>t.tonnelier).filter(Boolean))].sort();
  const futsAvecNotesFiltres = futsAvecNotes.filter(t=>{
    const notesT = notesForFut(t.id);
    if(anneeDegEff && !notesT.some(d=>campagneDeDeg(d)===anneeDegEff)) return false;
    if(filterDegSessionG && !notesT.some(d=>d.session===filterDegSessionG)) return false;
    return true;
  });
  const futsFiltres   = futsAvecNotesFiltres.filter(t=>{
    if(filterDegFut    && !t.id.toLowerCase().includes(filterDegFut.toLowerCase())) return false;
    if(filterDegCuvee  && t.denomination!==filterDegCuvee) return false;
    if(filterDegFabric && t.tonnelier!==filterDegFabric) return false;
    if(filterDegVolMin && (t.volume||0) < parseFloat(filterDegVolMin)) return false;
    if(filterDegVolMax && (t.volume||0) > parseFloat(filterDegVolMax)) return false;
    if(filterDegNote) {
      const ng = avgNoteG(t.id);
      if(ng==null) return false;
      if(filterDegNote==="0-2" && !(ng<2)) return false;
      if(filterDegNote==="2-3" && !(ng>=2&&ng<3)) return false;
      if(filterDegNote==="3-4" && !(ng>=3&&ng<4)) return false;
      if(filterDegNote==="4-5" && !(ng>=4&&ng<=5)) return false;
    }
    return true;
  });
  const hasFilter = filterDegFut||filterDegCuvee||filterDegFabric||filterDegVolMin||filterDegVolMax||filterDegNote;
  // Classement des dégustations : une ligne par VIN dégusté (fût + vin présent au moment de la note),
  // pour que les notes d'un ancien vin ne soient pas affichées sous le nom de la cuvée actuelle.
  // Notes visibles sur la page Dégustation (les notes archivées sont masquées sauf si on demande à les voir)
  const notesDansPeriode = (du, au) => degustations.filter(d=>{ const x=String(d.date||"").slice(0,10); return x && x>=du && x<=au; });
  const telechargerCSV = (nom, lignes) => {
    const csv = "\ufeff"+lignes.map(l=>l.map(v=>`"${String(v??"").replace(/"/g,'""')}"`).join(";")).join("\n");
    const url = URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
    const a = document.createElement("a"); a.href=url; a.download=nom; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),3000);
  };
  const csvNotes = (liste) => [["fut_id","vin","session","date","degustateur","boise","longueur","note_g","commentaire"],
    ...liste.map(d=>[d.futId, campagneDeNote(d)?.nom||"", d.session, d.date, d.degustateur, d.boise??"", d.longueur??"", d.noteG??"", d.commentaire||""])];
  const archiverPeriodeDeg = (archiver) => {
    if(!archDegDu || !archDegAu || archDegDu>archDegAu) return alert("Choisissez une période valide (du … au …).");
    const liste = notesDansPeriode(archDegDu, archDegAu).filter(d=>archiver ? !d.archivee : d.archivee);
    if(!liste.length) return alert(archiver ? "Aucune note à archiver sur cette période." : "Aucune note archivée sur cette période.");
    const msg = archiver
      ? `Archiver ${liste.length} note(s) de dégustation du ${fmt(archDegDu)} au ${fmt(archDegAu)} ?\n\nElles ne seront plus affichées sur la page Dégustation (ni dans le classement) mais restent dans la fiche de chaque fût. Un fichier CSV de ces notes va être téléchargé.`
      : `Désarchiver ${liste.length} note(s) du ${fmt(archDegDu)} au ${fmt(archDegAu)} ?`;
    if(!window.confirm(msg)) return;
    if(archiver) telechargerCSV(`degustations_archivees_${archDegDu}_au_${archDegAu}.csv`, csvNotes(liste));
    const ids = new Set(liste.map(d=>d.id));
    const maj = liste.map(d=>archiver ? {...d, archivee:true, archiveeLe:new Date().toISOString().slice(0,10)} : {...d, archivee:false});
    setDegustations(prev=>prev.map(d=>ids.has(d.id)?maj.find(x=>x.id===d.id):d));
    maj.forEach(d=>saveDegustation(d));
    setShowArchiveDeg(false);
  };
  // Comparaison de deux sessions : une ligne par vin (fût + campagne) dégusté
  const comparaisonSessions = (()=>{
    if(!cmpSessA || !cmpSessB) return null;
    const moy = (arr) => { const v=arr.filter(x=>x!=null&&!isNaN(x)); return v.length?v.reduce((a,b)=>a+b,0)/v.length:null; };
    const lignes = {};
    degustations.filter(d=>d.session===cmpSessA||d.session===cmpSessB).forEach(d=>{
      const c = campagneDeNote(d); const cle = `${d.futId}|${c?.cle||"?"}`;
      const l = (lignes[cle] ||= {cle, futId:d.futId, vin:c?.nom||"Vin non identifié", mill:c?.mill||"", A:[], B:[]});
      if(d.session===cmpSessA) l.A.push(d); if(d.session===cmpSessB) l.B.push(d);
    });
    let res = Object.values(lignes).map(l=>{
      const r = {...l,
        ngA:moy(l.A.map(d=>d.noteG)), ngB:moy(l.B.map(d=>d.noteG)),
        bA:moy(l.A.map(d=>d.boise)),  bB:moy(l.B.map(d=>d.boise)),
        lA:moy(l.A.map(d=>d.longueur)), lB:moy(l.B.map(d=>d.longueur))};
      r.delta = (r.ngA!=null&&r.ngB!=null) ? r.ngB-r.ngA : null;
      return r;
    });
    const communs = res.filter(r=>r.A.length&&r.B.length);
    if(!cmpTousFuts) res = communs;
    res.sort((a,b)=> cmpTri==="fut" ? String(a.futId).localeCompare(String(b.futId),"fr",{numeric:true})
      : cmpTri==="noteB" ? (b.ngB??-9)-(a.ngB??-9) : (b.delta??-99)-(a.delta??-99));
    const avgOf = (arr,k)=>moy(arr.map(r=>r[k]));
    return {lignes:res, nbCommuns:communs.length,
      moyA:avgOf(communs,"ngA"), moyB:avgOf(communs,"ngB"),
      hausse:communs.filter(r=>r.delta>0.25).length, baisse:communs.filter(r=>r.delta<-0.25).length,
      stable:communs.filter(r=>r.delta!=null&&Math.abs(r.delta)<=0.25).length};
  })();

  const lignesDegustation = (()=>{
    const moy = (arr) => arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : null;
    const groupes = {};
    degVisibles.forEach(d=>{
      if(anneeDegEff && campagneDeDeg(d)!==anneeDegEff) return;
      if(filterDegSessionG && d.session!==filterDegSessionG) return;
      const t = tonneaux.find(x=>x.id===d.futId); if(!t) return;
      const c = campagneDeNote(d);
      const actuel = !!c?.actuelle;
      const cuvee = c?.nom || "Vin non identifié";
      const mill = c?.mill || "";
      const dest = (!actuel && c?.sortie) ? `→ ${c.sortie}${c.fin?` le ${fmt(c.fin)}`:""}` : "";
      const cle = `${t.id}|${c?.cle||"?"}`;
      (groupes[cle] ||= {cle, t, actuel, cuvee, mill, dest, notes:[]}).notes.push(d);
    });
    return Object.values(groupes).map(g=>({
      ...g,
      ng: moy(g.notes.map(d=>d.noteG).filter(Boolean)),
      nb: moy(g.notes.map(d=>d.boise).filter(Boolean)),
      nl: moy(g.notes.map(d=>d.longueur).filter(Boolean)),
      sessions: [...new Set(g.notes.map(d=>d.session))],
    })).filter(g=>{
      const t=g.t;
      if(filterDegFut    && !t.id.toLowerCase().includes(filterDegFut.toLowerCase())) return false;
      if(filterDegCuvee  && g.cuvee!==filterDegCuvee) return false;
      if(filterDegFabric && t.tonnelier!==filterDegFabric) return false;
      if(filterDegVolMin && (t.volume||0) < parseFloat(filterDegVolMin)) return false;
      if(filterDegVolMax && (t.volume||0) > parseFloat(filterDegVolMax)) return false;
      if(filterDegNote) {
        const ng=g.ng; if(ng==null) return false;
        if(filterDegNote==="0-2" && !(ng<2)) return false;
        if(filterDegNote==="2-3" && !(ng>=2&&ng<3)) return false;
        if(filterDegNote==="3-4" && !(ng>=3&&ng<4)) return false;
        if(filterDegNote==="4-5" && !(ng>=4&&ng<=5)) return false;
      }
      return true;
    }).sort((a,b)=>(b.ng||0)-(a.ng||0));
  })();

  return (
    <div style={s.app}>
      <link href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700&family=IBM+Plex+Mono:wght@400;600&family=Lora:wght@400;500;600&display=swap" rel="stylesheet"/>
      {appError && <div style={{position:"fixed",top:0,left:0,right:0,background:"red",color:"white",padding:"20px",zIndex:9999,fontSize:"12px",fontFamily:"monospace",whiteSpace:"pre-wrap"}}>{String(appError)}</div>}
      <style>{`
  body { background:#f0e9d6; }
  .fut-actions { opacity:0 !important; transition:opacity 0.15s; }
  div:hover > .fut-actions { opacity:1 !important; }
  button:hover { filter:brightness(0.96); }
  input:focus, select:focus, textarea:focus { border-color:#b8860b !important; box-shadow:0 0 0 2px rgba(201,169,110,0.15) !important; outline:none; }
  ::-webkit-scrollbar { width:6px; } ::-webkit-scrollbar-track { background:#e8dcc6; } ::-webkit-scrollbar-thumb { background:#c8b894; border-radius:3px; }
`}</style>

      {/* NAV */}
      <nav style={{...s.nav, flexWrap:"nowrap", overflowX:"auto", WebkitOverflowScrolling:"touch"}} className="nav-scroll">
        <div style={s.brand}>Nowack</div>
        {MENU_GROUPES.map(g=>(
          <button key={g.id} style={{...s.navBtn(groupeActif?.id===g.id),whiteSpace:"nowrap",...(menuOuvert?.id===g.id?{color:"#2C3E50"}:{})}}
            onClick={e=>{
              if(g.pages.length===1){ setMenuOuvert(null); setView(g.pages[0][0]); refreshFromFirebase(); return; }
              const r=e.currentTarget.getBoundingClientRect();
              setMenuOuvert(m=>m?.id===g.id?null:{id:g.id, x:r.left, y:r.bottom});
            }}>
            {g.lbl}{g.pages.length>1&&<span style={{fontSize:"9px",marginLeft:"5px",opacity:0.7}}>{menuOuvert?.id===g.id?"▴":"▾"}</span>}
          </button>
        ))}
        <div style={{flex:1}}/>
        <div style={{display:"flex",gap:"8px",alignItems:"center"}}>

          <button style={{...s.ghost,fontSize:"11px",color:"#2d6a00",borderColor:"#7ab84880"}} onClick={()=>refreshFromFirebase(true)} title="Synchroniser avec Firebase">
            <i className="ti ti-refresh" style={{marginRight:"4px"}}/>Sync
          </button>
        </div>
      </nav>
      {/* Menu déroulant de la rubrique (position fixe : la barre de navigation défile horizontalement) */}
      {menuOuvert&&(()=>{ const g=MENU_GROUPES.find(x=>x.id===menuOuvert.id); if(!g) return null; return (<>
        <div onClick={()=>setMenuOuvert(null)} style={{position:"fixed",inset:0,zIndex:1500}}/>
        <div style={{position:"fixed",left:Math.max(8,Math.min(menuOuvert.x, window.innerWidth-230)),top:menuOuvert.y,zIndex:1501,minWidth:"210px",background:"#fffdf7",border:"1px solid #d4c4a0",borderTop:"2px solid #b8860b",borderRadius:"0 0 8px 8px",boxShadow:"0 6px 18px rgba(60,40,10,0.15)",padding:"4px 0"}}>
          {g.pages.map(([v,l])=>{ const actif = view===v || (v==="tonneaux" && view==="fiche"); return (
            <button key={v} type="button" onClick={()=>{ setMenuOuvert(null); setView(v); refreshFromFirebase(); }}
              onMouseEnter={e=>{ if(!actif) e.currentTarget.style.background="#F5EEDC"; }} onMouseLeave={e=>{ if(!actif) e.currentTarget.style.background="transparent"; }}
              style={{display:"block",width:"100%",textAlign:"left",padding:"10px 16px",border:"none",borderLeft:`3px solid ${actif?"#b8860b":"transparent"}`,background:actif?"#F5EEDC":"transparent",
                color:actif?"#2C3E50":"#5a4a30",fontWeight:actif?600:400,fontSize:"13px",cursor:"pointer",fontFamily:"'IBM Plex Mono',monospace"}}>{l}</button>
          ); })}
        </div>
      </>); })()}
      {fbErreur&&(
        <div style={{background:"#b03a2e",color:"#fff",padding:"12px 28px",fontSize:"13px",lineHeight:1.5}}>
          <b>⚠ La base de données ne répond pas : les données affichées sont incomplètes ou anciennes.</b> Vos données ne sont pas perdues, mais rien ne sera enregistré tant que la connexion n'est pas rétablie.
          <div style={{fontSize:"11px",opacity:0.9,marginTop:"3px"}}>Détail : {fbErreur}{/quota|resource-exhausted/i.test(fbErreur)?" — quota gratuit Firebase dépassé : il se remet à zéro chaque jour vers 9 h.":""}
            <button type="button" onClick={()=>refreshFromFirebase(true)} style={{marginLeft:"10px",background:"#fff",color:"#b03a2e",border:"none",borderRadius:"4px",padding:"2px 10px",cursor:"pointer",fontSize:"11px",fontWeight:600}}>Réessayer</button>
          </div>
        </div>
      )}
      <div style={s.main}>

        {/* -- DASHBOARD -- */}
        {view==="dashboard" && (
          <div>
            {/* DOSSIER AUDIT BIO */}
            <div style={{...s.card,marginBottom:"20px",borderLeft:"3px solid #2d6a00"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:"12px"}}>
                <div>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"16px",color:"#2C3E50"}}>Dossier audit bio</div>
                  <div style={{fontSize:"11px",color:"#9a8870",marginTop:"2px"}}>Registres + documents classés par dossier, en un seul fichier .zip</div>
                </div>
                <div style={{display:"flex",gap:"8px",alignItems:"flex-end",flexWrap:"wrap"}}>
                  <div><div style={s.lbl}>Du</div><input type="date" style={{...s.inp,width:"150px"}} value={auditDebut} onChange={e=>setAuditDebut(e.target.value)}/></div>
                  <div><div style={s.lbl}>Au</div><input type="date" style={{...s.inp,width:"150px"}} value={auditFin} onChange={e=>setAuditFin(e.target.value)}/></div>
                  <div style={{display:"flex",flexDirection:"column",gap:"4px"}}>
                    <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{const a=new Date().getFullYear(); setAuditDebut(a+"-01-01"); setAuditFin(new Date().toISOString().slice(0,10));}}>Année en cours</button>
                    <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{const a=new Date().getFullYear()-1; setAuditDebut(a+"-01-01"); setAuditFin(a+"-12-31");}}>Année précédente</button>
                  </div>
                  <button style={{...s.btn,opacity:auditEnCours?0.6:1}} disabled={auditEnCours} onClick={telechargerDossierAuditBio}>
                    {auditEnCours?"Préparation…":"↓ Télécharger le dossier"}
                  </button>
                </div>
              </div>
              {auditResultat && (
                <div style={{marginTop:"12px",fontSize:"12px",background:auditResultat.alertes.length?"#fbe8c8":"#d4edc0",color:auditResultat.alertes.length?"#7a5200":"#2d6a00",borderRadius:"6px",padding:"8px 12px"}}>
                  {auditResultat.alertes.length
                    ? <><b>Dossier téléchargé. Points à vérifier :</b><ul style={{margin:"4px 0 0 18px",padding:0}}>{auditResultat.alertes.map((a,i)=><li key={i}>{a}</li>)}</ul></>
                    : <b>Dossier téléchargé, aucun point d'alerte détecté.</b>}
                </div>
              )}
            </div>


            {/* SECTION 1 : STOCK CHAI */}
            <div style={{display:"flex",alignItems:"center",gap:"10px",marginBottom:"16px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50",fontWeight:500}}>Stock chai</div>
              <div style={{flex:1,height:"1px",background:"linear-gradient(to right, #d4c4a0, transparent)"}}/>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(180px,1fr))",gap:"12px",marginBottom:"12px"}}>
              {(()=>{
                // Type de vin d'un fût : Champagne = Vins clairs AOC + Vins de réserve AOC + RI ; Coteaux et Ratafia à part.
                // Un fût nommé « Ratafia » ou « Coteaux » est classé comme tel même si son appellation n'a pas été changée.
                const num = (v) => { const n = parseFloat(String(v??"").replace(",",".")); return isNaN(n) ? 0 : n; };
                const typeVin = (t) => {
                  const a = t.appellation||"", nom = String(t.denomination||"");
                  if(a==="ratafia" || /ratafia/i.test(nom)) return "ratafia";
                  if(a==="coteaux" || /coteaux/i.test(nom)) return "coteaux";
                  if(a.startsWith("vins_clairs")) return "vc";
                  if(a==="vins_reserve") return "vr";
                  if(a==="ri") return "ri";
                  return "autre";
                };
                const futsActifs = tonneaux.filter(t=>t.statut!=="vide" && num(t.contenuActuel)>0);
                const isChampagne = t => ["vc","vr","ri"].includes(typeVin(t));
                const hl = (futs) => futs.reduce((s,t)=>s+num(t.contenuActuel),0)/100;
                const riHL = (futs) => futs.reduce((s,t)=>{ const vri=num(t.volumeRI); return s+(t.appellation==="ri"?(vri>0?vri:num(t.contenuActuel)):vri)/100; },0);
                const champ = futsActifs.filter(isChampagne);
                const totalCap = tonneaux.filter(isChampagne).reduce((s,t)=>s+num(t.volume),0);
                // Total Champagne = RI actuelle + Vins clairs AOC tirables + Vins de réserve AOC tirables
                // (mêmes calculs que les blocs « RI actuelle » et « Vins Clairs / Réserve AOC » affichés en dessous)
                const totalRI = riHL(champ);
                const aocHL = (futs) => futs.reduce((s,t)=>s+Math.max(0,num(t.contenuActuel)-num(t.volumeRI))/100,0);
                const vc = champ.filter(t=>typeVin(t)==="vc"), vr = champ.filter(t=>typeVin(t)==="vr");
                const totalTirable = aocHL(vc) + aocHL(vr);
                const totalVinHL = totalRI + totalTirable;
                // Reste éventuel des fûts classés RI au-delà de leur volume RI : non compté, signalé
                const resteRI = champ.filter(t=>typeVin(t)==="ri" && num(t.volumeRI)>0 && num(t.contenuActuel)>num(t.volumeRI));
                const futsCoteaux = futsActifs.filter(t=>typeVin(t)==="coteaux"), futsRatafia = futsActifs.filter(t=>typeVin(t)==="ratafia");
                const totalRatafiaHL = hl(futsRatafia);
                const degreRatafia = parseFloat(degresRatafia[0]?.degre) || 18;
                const hlapRatafia = totalRatafiaHL*degreRatafia/100;
                // Détail du total Champagne : part AOC (hors RI) des vins clairs et des vins de réserve, plus la RI
                const detailChamp = `RI ${totalRI.toFixed(2)} + Vins clairs AOC ${aocHL(vc).toFixed(2)} + Réserve AOC ${aocHL(vr).toFixed(2)} HL`;
                const malNommes = futsActifs.filter(t=>["coteaux","ratafia"].includes(typeVin(t)) && !["coteaux","ratafia"].includes(t.appellation));
                const sansAppellation = futsActifs.filter(t=>typeVin(t)==="autre");
                // Répartition BIO / non BIO (certification du fût)
                const estBio = t => t.certif==="BIO";
                const split = (fn, futs) => ({bio:fn(futs.filter(estBio)), nonBio:fn(futs.filter(t=>!estBio(t)))});
                // Mêmes règles pour la répartition BIO / non BIO
                const tirable = (futs) => aocHL(futs.filter(t=>["vc","vr"].includes(typeVin(t))));
                const volChamp = (futs) => riHL(futs) + tirable(futs);
                const alerte = [
                  malNommes.length ? `${malNommes.length} fût(s) nommé(s) Coteaux/Ratafia mais classé(s) en vins clairs/réserve/RI (exclus du Champagne) : ${malNommes.map(t=>t.id).join(", ")}` : "",
                  sansAppellation.length ? `${sansAppellation.length} fût(s) plein(s) sans appellation (non comptés) : ${sansAppellation.map(t=>t.id).join(", ")}` : "",
                  resteRI.length ? `${resteRI.length} fût(s) classé(s) RI contenant plus que leur volume RI (le surplus n'est pas compté) : ${resteRI.map(t=>`${t.id} (+${((num(t.contenuActuel)-num(t.volumeRI))/100).toFixed(2)} HL)`).join(", ")}` : "",
                ].filter(Boolean).join(" — ");
                return [
                  {lbl:"Volume Champagne",val:totalVinHL.toFixed(2)+" HL",sub:`cap. ${(totalCap/100).toFixed(0)} HL`,rep:split(volChamp,champ)},
                  {lbl:"Volume tirable",val:totalTirable.toFixed(2)+" HL",sub:"~"+Math.floor(totalTirable*100/0.75).toLocaleString("fr-FR")+" btl 75cl",col:"#1a7a40",rep:split(tirable,champ)},
                  ...(hl(futsCoteaux)>0?[{lbl:"Coteaux Champenois",rep:split(hl,futsCoteaux),val:hl(futsCoteaux).toFixed(2)+" HL",sub:"",col:"#8B0000"}]:[]),
                  ...(totalRatafiaHL>0?[{lbl:"Ratafia",val:totalRatafiaHL.toFixed(2)+" HL",sub:`≈ ${hlapRatafia.toFixed(2)} HL d'alcool pur (à ${degreRatafia}°)`,col:"#5c2a08",ratafia:true,rep:split(hl,futsRatafia)}]:[]),
                ].map((k,i)=>(
                  <div key={i} style={s.card}>
                    <div style={s.lbl}>{k.lbl}</div>
                    <div style={{fontSize:"28px",fontWeight:700,color:k.col||"#8B7355",letterSpacing:"-0.5px"}}>{k.val}</div>
                    <div style={{fontSize:"11px",color:"#9a8870",marginTop:"4px"}}>{k.sub}</div>
                    {k.rep&&<RepartitionBio bio={k.rep.bio} nonBio={k.rep.nonBio} unite="HL" decimales={2}/>}
                    {k.ratafia&&<button style={{...s.ghostSm,fontSize:"10px",marginTop:"6px",padding:"3px 8px"}} onClick={()=>{setDegreRatafiaForm(String(degreRatafia));setShowDegreRatafiaForm(true);}}>Modifier le degré</button>}
                  </div>
                ));
              })()}
            </div>
            {(()=>{
              const annee = new Date().getFullYear().toString();
              const riRequisAnnee = riRequis.find(r=>r.annee===annee);
              const isChampagneRI = t => t.appellation&&(t.appellation.startsWith("vins_clairs") || t.appellation==="vins_reserve" || t.appellation==="ri") && !/ratafia|coteaux/i.test(t.denomination||"");
              const futsRI = tonneaux.filter(t=>t.statut!=="vide").filter(isChampagneRI).map(t=>{
                const vri = parseFloat(t.volumeRI)||0;
                const contribution = t.appellation==="ri" ? (vri>0?vri:(t.contenuActuel||0))/100 : vri/100;
                return {...t, contribution, divise: vri>0};
              }).filter(t=>t.contribution>0);
              const totalRI = futsRI.reduce((s,t)=>s+t.contribution,0);
              const riOk = !riRequisAnnee || totalRI>=(parseFloat(riRequisAnnee.volumeHL)||0);
              return (
                <div style={{marginBottom:"12px"}}>
                  <div style={{...s.card,padding:"10px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",background:riOk?"#fff":"#fde8e8",border:riOk?"0.5px solid #d4c4a0":"1px solid #f0b4b4"}}>
                    <div style={{display:"flex",gap:"24px",alignItems:"center"}}>
                      <div><div style={{fontSize:"10px",color:"#9a8870",textTransform:"uppercase",letterSpacing:"0.05em"}}>RI actuelle</div><div style={{fontSize:"18px",fontWeight:600,color:riOk?"#8B0000":"#cc2222"}}>{totalRI.toFixed(2)} <span style={{fontSize:"11px"}}>HL</span></div></div>
                      <div><div style={{fontSize:"10px",color:"#9a8870",textTransform:"uppercase",letterSpacing:"0.05em"}}>RI requise {annee}</div><div style={{fontSize:"18px",fontWeight:600,color:"#9a8870"}}>{riRequisAnnee?.volumeHL||"-"} <span style={{fontSize:"11px"}}>HL</span></div></div>
                      {!riOk&&<div style={{fontSize:"12px",color:"#cc2222",fontWeight:500}}>RI insuffisante</div>}
                    </div>
                    <div style={{display:"flex",gap:"8px"}}>
                      <button style={{...s.ghostSm,fontSize:"11px"}} onClick={()=>setShowRiDetail(v=>!v)}>{showRiDetail?"Masquer le détail":"Voir le détail"}</button>
                      <button style={{...s.ghostSm,fontSize:"11px"}} onClick={()=>setShowRiForm(true)}>Saisir RI requise</button>
                    </div>
                  </div>
                  {showRiDetail&&(
                    <div style={{...s.card,marginTop:"6px",padding:"10px 16px",fontSize:"12px"}}>
                      <div style={{fontWeight:500,color:"#2C3E50",marginBottom:"6px"}}>Détail du calcul ({futsRI.length} fût{futsRI.length>1?"s":""})</div>
                      {futsRI.sort((a,b)=>b.contribution-a.contribution).map(t=>(
                        <div key={t.id} style={{display:"flex",justifyContent:"space-between",padding:"3px 0",borderBottom:"0.5px solid #e8e0d0"}}>
                          <span style={{color:"#6a5838"}}>{t.id} — {t.appellation==="ri"?"RI":t.appellation==="vins_reserve"?"Vins réserve":"Vins clairs"}{t.appellation==="ri"&&!t.divise?" (non divisé, 100% RI)":""}</span>
                          <span style={{fontWeight:500}}>{t.contribution.toFixed(2)} HL</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })()}
            {(()=>{
              const pasCoteauxRatafia = t => !/ratafia|coteaux/i.test(t.denomination||"");
              const vinsClairs = tonneaux.filter(t=>t.appellation&&t.appellation.startsWith("vins_clairs")&&t.appellation!=="ri"&&t.statut!=="vide"&&pasCoteauxRatafia(t));
              const vinsReserve = tonneaux.filter(t=>t.appellation==="vins_reserve"&&t.statut!=="vide"&&pasCoteauxRatafia(t));
              const calcTirable = (futs) => futs.reduce((s,t)=>s+Math.max(0,((parseFloat(t.contenuActuel)||0)/100)-((parseFloat(t.volumeRI)||0)/100)),0);
              return (
                <div style={{...s.card,marginBottom:"28px",padding:"12px 16px"}}>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1px 1fr",gap:"0",alignItems:"center"}}>
                    <div style={{paddingRight:"16px"}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"6px"}}>
                        <span style={{fontFamily:"Georgia,serif",fontSize:"13px",color:"#2d6a00",fontWeight:500}}>Vins Clairs AOC</span>
                        <span style={{fontSize:"10px",color:"#9a8870"}}>{vinsClairs.length} futs</span>
                      </div>
                      <div style={{display:"flex",gap:"16px"}}>
                        <div><div style={{fontSize:"10px",color:"#9a8870",textTransform:"uppercase",letterSpacing:"0.05em"}}>Tirable</div><div style={{fontSize:"18px",fontWeight:600,color:"#1a7a40"}}>{calcTirable(vinsClairs).toFixed(2)} <span style={{fontSize:"11px"}}>HL</span></div></div>
                        <div><div style={{fontSize:"10px",color:"#9a8870",textTransform:"uppercase",letterSpacing:"0.05em"}}>~Bouteilles</div><div style={{fontSize:"18px",fontWeight:600,color:"#1a7a40"}}>{Math.floor(calcTirable(vinsClairs)*100/0.75).toLocaleString("fr-FR")} <span style={{fontSize:"11px"}}>btl</span></div></div>
                      </div>
                      <RepartitionBio bio={calcTirable(vinsClairs.filter(t=>t.certif==="BIO"))} nonBio={calcTirable(vinsClairs.filter(t=>t.certif!=="BIO"))} unite="HL tirables" decimales={2}/>
                    </div>
                    <div style={{width:"1px",background:"#d4c4a0",alignSelf:"stretch"}}/>
                    <div style={{paddingLeft:"16px"}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"6px"}}>
                        <span style={{fontFamily:"Georgia,serif",fontSize:"13px",color:"#2C3E50",fontWeight:500}}>Vins de Reserve AOC</span>
                        <span style={{fontSize:"10px",color:"#9a8870"}}>{vinsReserve.length} futs</span>
                      </div>
                      <div style={{display:"flex",gap:"16px"}}>
                        <div><div style={{fontSize:"10px",color:"#9a8870",textTransform:"uppercase",letterSpacing:"0.05em"}}>Tirable</div><div style={{fontSize:"18px",fontWeight:600,color:"#1a7a40"}}>{calcTirable(vinsReserve).toFixed(2)} <span style={{fontSize:"11px"}}>HL</span></div></div>
                        <div><div style={{fontSize:"10px",color:"#9a8870",textTransform:"uppercase",letterSpacing:"0.05em"}}>~Bouteilles</div><div style={{fontSize:"18px",fontWeight:600,color:"#1a7a40"}}>{Math.floor(calcTirable(vinsReserve)*100/0.75).toLocaleString("fr-FR")} <span style={{fontSize:"11px"}}>btl</span></div></div>
                      </div>
                      <RepartitionBio bio={calcTirable(vinsReserve.filter(t=>t.certif==="BIO"))} nonBio={calcTirable(vinsReserve.filter(t=>t.certif!=="BIO"))} unite="HL tirables" decimales={2}/>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* SECTION 2 : STOCK BOUTEILLES */}
            <div style={{display:"flex",alignItems:"center",gap:"10px",marginBottom:"16px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50",fontWeight:500}}>Stock bouteilles</div>
              <div style={{flex:1,height:"1px",background:"linear-gradient(to right, #d4c4a0, transparent)"}}/>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:"12px",marginBottom:"28px"}}>
              {(()=>{
                const now = new Date();
                const lots = stockBouteilles.map(l=>({...l,mois:l.dateTirage?Math.floor((now-new Date(l.dateTirage))/(1000*60*60*24*30.5)):0}));
                const total = lots.reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const moins15 = lots.filter(l=>l.mois<15).reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const plus15 = lots.filter(l=>l.mois>=15).reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const alertes = lots.filter(l=>l.mois>=14&&!l.passage15).length;
                const champagne = lots.filter(l=>!l.typeProduit||l.typeProduit==="champagne").reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const coteauxBlanc = lots.filter(l=>l.typeProduit==="coteaux_blanc").reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const coteauxRouge = lots.filter(l=>l.typeProduit==="coteaux_rouge").reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const ratafia = lots.filter(l=>l.typeProduit==="ratafia").reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                return [
                  {lbl:"Champagne",val:champagne+" btl",sub:moins15+" < 15 mois",col:"#8B7355"},
                  {lbl:"< 15 mois",val:moins15+" btl",sub:"non commercialisables",col:"#cc2222"},
                  {lbl:"> 15 mois",val:plus15+" btl",sub:"commercialisables",col:"#1a7a40"},
                  {lbl:"Alertes 15 mois",val:alertes+" lot(s)",sub:"a confirmer",col:"#c47800"},
                  ...(coteauxBlanc>0?[{lbl:"Coteaux Blanc",val:coteauxBlanc+" btl",sub:"",col:"#8B0000"}]:[]),
                  ...(coteauxRouge>0?[{lbl:"Coteaux Rouge",val:coteauxRouge+" btl",sub:"",col:"#8B0000"}]:[]),
                  ...(ratafia>0?[{lbl:"Ratafia",val:ratafia+" btl",sub:"",col:"#5c2a08"}]:[]),
                ].map((k,i)=>(
                  <div key={i} style={s.card}>
                    <div style={s.lbl}>{k.lbl}</div>
                    <div style={{fontSize:"28px",fontWeight:700,color:k.col,letterSpacing:"-0.5px"}}>{k.val}</div>
                    <div style={{fontSize:"11px",color:"#9a8870",marginTop:"4px"}}>{k.sub}</div>
                  </div>
                ));
              })()}
            </div>

            {/* SECTION 3 : ALERTES COIFFES */}
            {(()=>{
              const calcStock = (type) => coiffesStock.filter(c=>c.type===type||(type==="Export"&&c.type==="Export Magnum")).reduce((s,c)=>s+(c.operation==="achat"?parseInt(c.qte)||0:-(parseInt(c.qte)||0)),0);
              const alertesCRD = calcStock("CRD")<500;
              const alertesExp = calcStock("Export")<500;
              const alertesCRDMag = calcStock("CRD Magnum")<20;
              if(!alertesCRD&&!alertesExp&&!alertesCRDMag) return null;
              return (
                <div>
                  <div style={{display:"flex",alignItems:"center",gap:"10px",marginBottom:"16px"}}>
                    <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#cc2222",fontWeight:500}}>Alertes coiffes</div>
                    <div style={{flex:1,height:"1px",background:"linear-gradient(to right, #f0b4b4, transparent)"}}/>
                  </div>
                  <div style={{display:"grid",gap:"8px"}}>
                    {alertesCRD&&<div style={{padding:"10px 14px",background:"#fde8e8",border:"1px solid #f0b4b4",borderRadius:"6px",fontSize:"12px",color:"#cc2222"}}>CRD 75cl : {calcStock("CRD")} coiffes (seuil 500)</div>}
                    {alertesExp&&<div style={{padding:"10px 14px",background:"#fde8e8",border:"1px solid #f0b4b4",borderRadius:"6px",fontSize:"12px",color:"#cc2222"}}>Export (75cl + Magnum) : {calcStock("Export")} coiffes (seuil 500)</div>}
                    {alertesCRDMag&&<div style={{padding:"10px 14px",background:"#fde8e8",border:"1px solid #f0b4b4",borderRadius:"6px",fontSize:"12px",color:"#cc2222"}}>CRD Magnum : {calcStock("CRD Magnum")} coiffes (seuil 20)</div>}
                  </div>
                </div>
              );
            })()}

          </div>
        )}

        {/* -- VIGNE -- */}
        {view==="vigne" && (()=>{
          const allTraits = [...traitements].sort((a,b)=>new Date(b.date)-new Date(a.date));
          const campagnes = [...new Set(allTraits.map(t=>t.campagne))].sort().reverse();
          const traitsFiltres = filterTraitAn ? allTraits.filter(t=>t.campagne===filterTraitAn) : allTraits;
          const biodyFiltres  = filterTraitAn ? biodynamies.filter(b=>b.campagne===filterTraitAn) : biodynamies;
          const amendFiltres  = filterTraitAn ? amendements.filter(a=>a.campagne===filterTraitAn) : amendements;
          const cuivreParCampagne = {};
          campagnes.forEach(c=>{
            cuivreParCampagne[c] = allTraits.filter(t=>t.campagne===c).reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0);
          });
          const closed = isCampagneClosed(filterTraitAn);
          return (
            <div>
              {/* Header */}
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"14px",flexWrap:"wrap",gap:"8px"}}>
                <div style={{fontSize:"13px",color:"#7a6840"}}>{allTraits.length} traitement(s)</div>
                <div style={{display:"flex",gap:"8px",alignItems:"center"}}>
                  {filterTraitAn && !closed && (
                    <button style={{...s.ghost,fontSize:"11px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>cloturerCampagne(filterTraitAn)}>
                      Cloture campagne {filterTraitAn}
                    </button>
                  )}
                  {filterTraitAn && closed && (
                    <div style={{display:"flex",alignItems:"center",gap:"8px"}}>
                      <span style={{background:"#fdd0d0",color:"#cc2222",borderRadius:"4px",padding:"3px 10px",fontSize:"11px",fontFamily:"monospace"}}>Campagne {filterTraitAn} cloturee</span>
                      <button style={{...s.ghost,fontSize:"10px"}} onClick={()=>rouvrirCampagne(filterTraitAn)}>Rouvrir</button>
                    </div>
                  )}
                  {!closed && vigneTab==="traitements" && (
                    <button style={s.btn} onClick={()=>{setTraitForm({...TRAIT_EMPTY,campagne:filterTraitAn||new Date().getFullYear().toString()});setEditingTrait(null);setShowTraitForm(true);}}>
                      + Traitement
                    </button>
                  )}
                  {vigneTab==="traitements" && filterTraitAn && traitsFiltres.length>0 && (
                    <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportTraitementsPDF(filterTraitAn,traitsFiltres)}>↓ PDF</button>
                  )}
                  {!closed && vigneTab==="biodynamie" && (
                    <button style={s.btn} onClick={()=>{setBiodyForm(f=>({...f,campagne:filterTraitAn||new Date().getFullYear().toString()}));setShowBiodyForm(true);}}>
                      + Biodynamie
                    </button>
                  )}
                  {!closed && vigneTab==="amendements" && (
                    <button style={s.btn} onClick={()=>{setAmendForm(f=>({...f,campagne:filterTraitAn||new Date().getFullYear().toString()}));setShowAmendForm(true);}}>
                      + Amendement
                    </button>
                  )}
                  {vigneTab==="biodynamie" && filterTraitAn && biodyFiltres.length>0 && (
                    <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportBiodynamiePDF(filterTraitAn,biodyFiltres)}>↓ PDF</button>
                  )}
                  {vigneTab==="amendements" && filterTraitAn && amendFiltres.length>0 && (
                    <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportAmendementsPDF(filterTraitAn,amendFiltres,getSurfaceExploitee(filterTraitAn))}>↓ PDF</button>
                  )}
                </div>
              </div>

              {/* Filtre campagne */}
              <div style={{display:"flex",gap:"6px",marginBottom:"14px",flexWrap:"wrap",alignItems:"center"}}>
                <span style={{fontSize:"10px",letterSpacing:"0.1em",textTransform:"uppercase",color:"#9a8870",fontFamily:"monospace",marginRight:"4px"}}>Campagne :</span>
                {campagnes.map(c=>(
                  <button key={c} onClick={()=>setFilterTraitAn(c)}
                    style={{padding:"4px 10px",borderRadius:"4px",border:`0.5px solid ${filterTraitAn===c?"#2d6a00":"#d4c4a0"}`,background:filterTraitAn===c?"#d4edc0":"transparent",color:filterTraitAn===c?"#2d6a00":"#9a8870",fontSize:"11px",cursor:"pointer",fontFamily:"monospace",display:"flex",alignItems:"center",gap:"4px"}}>
                    {c}
                    {isCampagneClosed(c)&&<span style={{fontSize:"9px",color:"#cc2222"}}>cloturee</span>}
                    <span style={{background:cuivreParCampagne[c]>3000?"#fdd0d0":cuivreParCampagne[c]>2000?"#E8E0D0":"#d4edc0",color:cuivreParCampagne[c]>3000?"#cc2222":cuivreParCampagne[c]>2000?"#c47800":"#2d6a00",borderRadius:"3px",padding:"0 4px",fontSize:"10px",fontWeight:500}}>
                      {(cuivreParCampagne[c]/1000).toFixed(2)}kg Cu
                    </span>
                  </button>
                ))}
              </div>

              {/* KPIs */}
              {filterTraitAn && vigneTab==="traitements" && (()=>{
                const cu = cuivreParCampagne[filterTraitAn]||0;
                return (
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(120px,1fr))",gap:"8px",marginBottom:"14px"}}>
                    {[
                      {lbl:"Traitements",val:traitsFiltres.length},
                      {lbl:"Total Cuivre",val:`${(cu/1000).toFixed(3)}kg`,col:cu>3000?"#cc2222":cu>2000?"#c47800":"#1a7a40"},
                      {lbl:"Avril",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="04").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Mai",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="05").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Juin",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="06").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Juillet",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="07").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Aout",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="08").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                    ].map((k,i)=>(
                      <div key={i} style={{...s.card,padding:"10px 12px"}}>
                        <div style={s.lbl}>{k.lbl}</div>
                        <div style={{fontSize:"16px",fontWeight:500,color:k.col||"#8B7355",lineHeight:1.2}}>{k.val}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {filterTraitAn && vigneTab==="amendements" && (()=>{
                const nTot = amendFiltres.reduce((s,a)=>s+(parseFloat(a.nTotal)||0),0);
                const surfTot = amendFiltres.reduce((s,a)=>s+(parseFloat(a.surface)||0),0);
                const parProduit = {};
                amendFiltres.forEach(a=>{ if(a.produit) parProduit[a.produit]=(parProduit[a.produit]||0)+(parseFloat(a.nTotal)||0); });
                return (
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(120px,1fr))",gap:"8px",marginBottom:"14px"}}>
                    {[
                      {lbl:"Amendements",val:amendFiltres.length},
                      {lbl:"Total azote",val:`${Math.round(nTot*100)/100} kg N`,col:"#2d6a00"},
                      {lbl:"Surface amendée",val:`${Math.round(surfTot*1000)/1000} ha`},
                      {lbl:"Surface exploitée ✎",val:`${getSurfaceExploitee(filterTraitAn)} ha`,onClick:()=>modifierSurfaceExploitee(filterTraitAn)},
                      {lbl:"N/ha exploitation",val:getSurfaceExploitee(filterTraitAn)>0?`${Math.round(nTot/getSurfaceExploitee(filterTraitAn)*100)/100} kg`:"-",col:"#2d6a00",fort:true},
                      ...Object.entries(parProduit).filter(([,v])=>v>0).map(([p,v])=>({lbl:p,val:`${Math.round(v*100)/100} kg N`,col:"#185FA5"})),
                    ].map((k,i)=>(
                      <div key={i} onClick={k.onClick} title={k.onClick?"Cliquer pour modifier":undefined} style={{...s.card,padding:"10px 12px",cursor:k.onClick?"pointer":"default",border:k.fort?"1px solid #2d6a00":s.card.border}}>
                        <div style={s.lbl}>{k.lbl}</div>
                        <div style={{fontSize:"16px",fontWeight:500,color:k.col||"#8B7355",lineHeight:1.2}}>{k.val}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {/* Onglets */}
              <div style={{display:"flex",borderBottom:"0.5px solid #d4c4a0",marginBottom:"16px"}}>
                {[["traitements","Traitements"],["biodynamie","Biodynamie"],["amendements","Amendements"],["stockprod","Stock Produits"]].map(([tab,lbl])=>(
                  <button key={tab} style={s.tabBtn(vigneTab===tab)} onClick={()=>{setVigneTab(tab);setDocForm(null);}}>{lbl}</button>
                ))}
              </div>

              {/* === TRAITEMENTS === */}
              {vigneTab==="traitements" && (
                <div style={s.card}>
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                      <thead>
                        <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>
                          {["N°","Date","Surface","Produits · dose/ha · quantité totale","Cu/ha",""].map(h=>(
                            <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {traitsFiltres.map((t,i)=>{
                          const currentYear = new Date().getFullYear().toString();
                          const isHist = t.campagne !== currentYear;
                          const canEdit = !closed && !isHist;
                          return (
                            <tr key={t.id||i} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                              <td style={{padding:"8px 10px",fontFamily:"monospace",color:"#8B7355",fontWeight:500}}>N°{t.numero}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838"}}>{fmt(t.date)}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838",whiteSpace:"nowrap"}}>{/^[0-9]+([.,][0-9]+)?$/.test(String(t.surface||"").trim())?`${t.surface} ha`:t.surface}</td>
                              <td style={{padding:"8px 10px",minWidth:"340px"}}>
                                {/* Un produit par ligne : nom | dose / ha (mise en avant) | quantité totale appliquée */}
                                <div style={{display:"grid",gridTemplateColumns:"minmax(110px,1fr) auto auto",columnGap:"10px",rowGap:"4px",alignItems:"center"}}>
                                  {(t.produits||[]).map((p,j)=>{
                                    const coul = p.matiereActive==="Cuivre"?COUL_PRODUIT.cuivre:p.matiereActive==="Soufre"?COUL_PRODUIT.soufre:COUL_PRODUIT.autre;
                                    const dose = doseProduitTxt(p);
                                    const total = quantiteTotaleProduit(p, t.surface);
                                    return (
                                      <React.Fragment key={j}>
                                        <span style={{display:"flex",alignItems:"center",gap:"6px",fontSize:"12px",color:"#1a1205",fontWeight:500}}>
                                          <span style={{width:"7px",height:"7px",borderRadius:"50%",background:coul.pt,flexShrink:0}} title={p.matiereActive||""}/>
                                          {p.nom}
                                        </span>
                                        <span style={{background:dose?coul.bg:"#fdd0d0",color:dose?coul.fg:"#cc2222",borderRadius:"4px",padding:"2px 8px",fontSize:"12px",fontWeight:600,fontFamily:"monospace",whiteSpace:"nowrap",textAlign:"right"}}>
                                          {dose||"dose ?"}
                                        </span>
                                        <span style={{fontSize:"11px",color:"#6a5838",fontFamily:"monospace",whiteSpace:"nowrap",textAlign:"right"}} title="Quantité totale appliquée (dose x surface)">
                                          {total?`= ${total}`:""}
                                        </span>
                                      </React.Fragment>
                                    );
                                  })}
                                </div>
                                {t.observations&&<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic",marginTop:"2px"}}>{t.observations}</div>}
                              </td>
                              <td style={{padding:"8px 10px",fontWeight:500,color:parseFloat(t.cuivreTotal)>400?"#cc2222":parseFloat(t.cuivreTotal)>200?"#c47800":"#1a7a40",fontFamily:"monospace",whiteSpace:"nowrap"}}>
                                {t.cuivreTotal?`${t.cuivreTotal}g`:"-"}
                              </td>
                              <td style={{padding:"8px 10px",whiteSpace:"nowrap"}}>
                                {canEdit ? (
                                  <div style={{display:"flex",gap:"3px"}}>
                                    <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setTraitForm({...TRAIT_EMPTY,...t});setEditingTrait(t);setShowTraitForm(true);}}>Mod.</button>
                                    <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                      onClick={()=>{if(window.confirm("Supprimer ?")){ setTraitements(prev=>prev.filter(x=>x.id!==t.id)); fbDelete("traitements",t.id||""); if(t.produits?.length>0 && t.surface) deduireStock([], 0, t.produits, t.surface); }}}>Sup.</button>
                                  </div>
                                ) : <span style={{fontSize:"10px",color:"#9a8870",fontStyle:"italic"}}>{closed?"cloture":""}</span>}
                              </td>
                            </tr>
                          );
                        })}
                        {traitsFiltres.length===0&&<tr><td colSpan={6} style={{padding:"20px",color:"#9a8870",textAlign:"center",fontStyle:"italic"}}>Aucun traitement pour cette campagne.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* === STOCK PRODUITS === */}
              {vigneTab==="stockprod" && (
                <div>
                  {/* Actions */}
                  <div style={{display:"flex",gap:"8px",marginBottom:"14px",flexWrap:"wrap",alignItems:"center"}}>
                    <button style={s.btnSm} onClick={()=>{setProduitForm(PRODUIT_EMPTY);setEditingStockProd(null);setShowStockProdForm(true);}}>+ Ajouter un produit</button>
                    <div style={{marginLeft:"auto",fontSize:"11px",color:"#9a8870"}}>{stockProduits.length} produit(s)</div>
                  </div>
                  {stockProduits.length>0&&(
                    <div style={s.card}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead>
                          <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>

                        {["Produit","N°AMM","Substance active","Teneur Cu g/kg|L","Stock actuel","Actions"].map(h=>(
                              <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {stockProduits.map((p,i)=>{
                            const stock = parseFloat(p.stockActuel)||0;
                            const init  = parseFloat(p.stockInitial)||0;
                            const pct   = init>0 ? Math.round(stock/init*100) : 100;
                            return (
                              <tr key={p.id} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                                <td style={{padding:"8px 10px"}}>
                                  <div style={{fontWeight:500,color:"#1a1205"}}>{p.nom}</div>
                                  {p.fournisseur&&<div style={{fontSize:"10px",color:"#9a8870"}}>{p.fournisseur}</div>}
                                  <div style={{fontSize:"10px",marginTop:"2px",color:(p.categorie||"traitement")==="amendement"?"#2d6a00":(p.categorie==="biodynamie"?"#7a5200":"#185FA5")}}>{{traitement:"🛡️ Traitements",amendement:"🌱 Amendements",biodynamie:"✨ Biodynamie"}[p.categorie||"traitement"]}</div>
                                </td>
                                <td style={{padding:"8px 10px",fontFamily:"monospace",fontSize:"11px",color:"#9a8870"}}>{p.nAmm||"-"}</td>
                                <td style={{padding:"8px 10px"}}>
                                  {(()=>{ const sa=p.substanceActive||p.matiereActive||"-";
                                    return <span style={{background:sa==="Cuivre"?"#E8E0D0":sa==="Soufre"?"#e6f0fb":"#ede5d4",color:sa==="Cuivre"?"#2C3E50":sa==="Soufre"?"#185FA5":"#5f5e5a",borderRadius:"3px",padding:"1px 6px",fontSize:"10px",fontFamily:"monospace"}}>{sa}</span>;
                                  })()}
                                </td>
                                <td style={{padding:"8px 10px",fontFamily:"monospace",fontWeight:500}}>
                                  {parseFloat(p.teneurCuivre)>0
                                    ?<span style={{color:"#c47800"}}>{p.teneurCuivre}g/{p.unite} <span style={{fontSize:"10px",color:"#9a8870",fontWeight:400}}>({Math.round(parseFloat(p.teneurCuivre)/10)}%)</span></span>
                                    :<span style={{color:"#9a8870"}}>-</span>}
                                </td>
                                <td style={{padding:"8px 10px"}}>
                                  <div style={{display:"flex",alignItems:"center",gap:"6px"}}>
                                    <button style={{background:"#f0f0f0",border:"none",borderRadius:"3px",width:"20px",height:"20px",cursor:"pointer",fontWeight:700,color:"#555"}} onClick={()=>updateStockProduit(p.id,-1)}>-</button>
                                    <span style={{fontWeight:500,color:stock<0?"#cc2222":stock===0?"#c47800":pct<20?"#c47800":"#1a7a40",minWidth:"50px",textAlign:"center",fontFamily:"monospace"}}>
                                      {stock} {p.unite}
                                    </span>
                                    <button style={{background:"#f0f0f0",border:"none",borderRadius:"3px",width:"20px",height:"20px",cursor:"pointer",fontWeight:700,color:"#555"}} onClick={()=>updateStockProduit(p.id,1)}>+</button>
                                  </div>
                                  <div style={{height:"3px",background:"#e8dcc6",borderRadius:"2px",marginTop:"4px",width:"80px"}}>
                                    <div style={{height:"100%",borderRadius:"2px",background:pct<20?"#cc2222":pct<50?"#c47800":"#1a7a40",width:`${Math.min(100,pct)}%`}}/>
                                  </div>
                                </td>
                                <td style={{padding:"8px 10px"}}>
                                  <div style={{display:"flex",gap:"3px"}}>
                                    <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setProduitForm({...PRODUIT_EMPTY,...p});setEditingStockProd(p);setShowStockProdForm(true);}}>Mod.</button>
                                    <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                      onClick={()=>{if(window.confirm("Supprimer ?")){ setStockProduits(prev=>prev.filter(x=>x.id!==p.id)); fbDelete("stockProduits",p.id); }}}>Sup.</button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div style={{marginBottom:"14px"}}><LienJustificatifs cats={["stock_produits"]} titre="Factures / BL d'achat de produits"/></div>
                  {/* Catalogue rapide */}
                  {stockProduits.length===0&&(
                    <div style={{...s.card,marginBottom:"14px"}}>
                      <div style={{...s.lbl,marginBottom:"10px"}}>Ajout rapide depuis le catalogue</div>
                      <div style={{display:"flex",gap:"6px",flexWrap:"wrap"}}>
                        {CATALOGUE_PRODUITS.filter(c=>!stockProduits.find(p=>p.nAmm===c.nAmm)).map((c,i)=>(
                          <button key={i} onClick={()=>addFromCatalogue(c)}
                            style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"5px",padding:"6px 12px",fontSize:"11px",cursor:"pointer",color:"#2C3E50",fontFamily:"monospace",display:"flex",alignItems:"center",gap:"5px"}}>
                            <span style={{background:(c.substanceActive||c.matiereActive)==="Cuivre"?"#E8E0D0":(c.substanceActive||c.matiereActive)==="Soufre"?"#e6f0fb":"#ede5d4",color:(c.substanceActive||c.matiereActive)==="Cuivre"?"#2C3E50":"#185FA5",borderRadius:"3px",padding:"0 4px",fontSize:"9px"}}>{c.substanceActive||c.matiereActive}</span>
                            + {c.nom}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {vigneTab==="biodynamie" && (
                <div style={s.card}>
                  {biodyFiltres.length===0&&<div style={{color:"#9a8870",fontSize:"13px",padding:"12px 0",fontStyle:"italic"}}>Aucun passage biodynamique pour cette campagne.</div>}
                  {biodyFiltres.length>0&&(
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                      <thead>
                        <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>
                          {["Date","Surface","Produit · dose/ha · quantité totale","Observations",""].map(h=>(
                            <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {biodyFiltres.sort((a,b)=>new Date(a.date)-new Date(b.date)).map((b,i)=>(
                          <tr key={b.id} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                            <td style={{padding:"8px 10px",color:"#6a5838"}}>{fmt(b.date)}</td>
                            <td style={{padding:"8px 10px",color:"#6a5838",whiteSpace:"nowrap"}}>{surfaceTxt(b.surface)}</td>
                            <td style={{padding:"8px 10px",minWidth:"340px"}}>
                              <div style={GRILLE_PRODUITS}>
                                {renderLigneProduit("p", b.produit, COUL_PRODUIT.biodynamie, doseProduitTxt({dose:b.dose,unite:b.unite||"g"}), quantiteTotaleProduit({dose:b.dose,unite:b.unite||"g"}, b.surface), "Biodynamie")}
                              </div>
                            </td>
                            <td style={{padding:"8px 10px",color:"#7a6840",fontStyle:"italic",fontSize:"11px"}}>{b.observations}</td>
                            <td style={{padding:"8px 10px"}}>
                              {!closed&&(
                                <div style={{display:"flex",gap:"3px"}}>
                                  <button style={{...s.ghostSm,fontSize:"10px"}}
                                    onClick={()=>{setBiodyForm({campagne:b.campagne,date:b.date,surface:b.surface,produit:b.produit,dose:b.dose||"",unite:b.unite||"g",observations:b.observations});setEditingBiody(b);setShowBiodyForm(true);}}>Mod.</button>
                                  <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                    onClick={()=>{if(window.confirm("Supprimer ?")){ setBiodynamies(prev=>prev.filter(x=>x.id!==b.id)); fbDelete("biodynamies",b.id); if(b.produit && b.surface && b.dose) deduireStock([], 0, [{nom:b.produit,dose:b.dose,unite:b.unite||"g"}], b.surface); }}}>Sup.</button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {/* === AMENDEMENTS === */}
              {vigneTab==="amendements" && (
                <div style={s.card}>
                  {amendFiltres.length===0&&<div style={{color:"#9a8870",fontSize:"13px",padding:"12px 0",fontStyle:"italic"}}>Aucun amendement pour cette campagne.</div>}
                  {amendFiltres.length>0&&(
                    <div style={{overflowX:"auto"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead>
                          <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>
                            {["Date","Surface","Produit · dose/ha · quantité totale","N total","N/ha","Parcelle / observations",""].map(h=>(
                              <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {amendFiltres.sort((a,b)=>(a.timestamp||"").localeCompare(b.timestamp||"")).map((a,i)=>(
                            <tr key={a.id} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                              <td style={{padding:"8px 10px",color:"#6a5838",whiteSpace:"nowrap"}}>{a.date?fmt(a.date):"-"}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838",whiteSpace:"nowrap"}}>{surfaceTxt(a.surface)}</td>
                              <td style={{padding:"8px 10px",minWidth:"340px"}}>
                                <div style={GRILLE_PRODUITS}>
                                  {(()=>{ const d=doseAmendement(a); return renderLigneProduit("p", a.produit, COUL_PRODUIT.amendement, d.dose, d.total, "Amendement"); })()}
                                </div>
                              </td>
                              <td style={{padding:"8px 10px",color:"#6a5838",fontFamily:"monospace",whiteSpace:"nowrap"}}>{a.nTotal?`${a.nTotal} kg`:"-"}</td>
                              <td style={{padding:"8px 10px",fontFamily:"monospace",whiteSpace:"nowrap"}}>{a.nParHa?<span style={{background:"#eef1f4",color:"#2C3E50",borderRadius:"4px",padding:"2px 7px",fontWeight:600}}>{a.nParHa} kg/ha</span>:"-"}</td>
                              <td style={{padding:"8px 10px",color:"#7a6840",fontStyle:"italic",fontSize:"11px"}}>{a.parcelle?<span style={{fontStyle:"normal",color:"#2C3E50",marginRight:"6px"}}>{a.parcelle}</span>:null}{a.observations}</td>
                              <td style={{padding:"8px 10px"}}>
                                {!closed&&(
                                  <div style={{display:"flex",gap:"3px"}}>
                                    <button style={{...s.ghostSm,fontSize:"10px"}}
                                      onClick={()=>{setAmendForm({campagne:a.campagne,parcelle:a.parcelle||"",date:a.date||"",surface:a.surface,produit:a.produit,quantite:a.quantite,nTotal:a.nTotal,nParHa:a.nParHa,observations:a.observations,teneurAzote:a.teneurAzote||""});setEditingAmend(a);setShowAmendForm(true);}}>Mod.</button>
                                    <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                      onClick={()=>{if(window.confirm("Supprimer ?")){ setAmendements(prev=>prev.filter(x=>x.id!==a.id)); fbDelete("amendements",a.id); if(a.produit && a.quantite){ const sp=findStockProd(a.produit); if(sp){ const q=parseFloat(a.quantite.replace(/[^0-9.]/g,""))||0; const updated={...sp,stockActuel:String(Math.round(((parseFloat(sp.stockActuel)||0)+q)*100)/100)}; setStockProduits(prev=>prev.map(x=>x.id===sp.id?updated:x)); fbSave("stockProduits",sp.id,updated); } } }}}>Sup.</button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Documents : regroupés dans l'onglet Justificatifs */}
              {["traitements","biodynamie","amendements"].includes(vigneTab) && filterTraitAn && (
                <LienJustificatifs cats={[vigneTab]} campagne={filterTraitAn} titre="Documents : calendriers, factures, certificats bio, fiches techniques"/>
              )}
            </div>
          );
        })()}

        {/* -- TONNEAUX -- */}
        {view==="tonneaux" && (
          <div>
            {/* Onglets principaux */}
            <div style={{display:"flex",gap:"0",marginBottom:"20px",borderBottom:"1px solid #d4c4a0"}}>
              {[["futscuves","Futs et Cuves"],["cuverie","Cuverie"]].map(([key,lbl])=>(
                <button key={key} onClick={()=>setTonneauxTab(key)} style={{padding:"10px 20px",border:"none",borderBottom:tonneauxTab===key?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:tonneauxTab===key?"#2C3E50":"#9a8870",fontWeight:tonneauxTab===key?500:400,fontSize:"13px",cursor:"pointer",fontFamily:"Georgia,serif"}}>
                  {lbl}
                </button>
              ))}
            </div>

            {tonneauxTab==="cuverie"&&(
              <div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"16px"}}>
                  <div style={{fontSize:"13px",color:"#7a6840"}}>{cuvesCuverie.length} cuve(s) de cuverie</div>
                  <div style={{display:"flex",gap:"8px"}}>
                    <button style={s.ghost} onClick={()=>setShowPlanChai(true)}>🗺 Voir le plan</button>
                    
                    <button style={s.btn} onClick={()=>{setCuverieForm(CUVERIE_EMPTY);setEditingCuverie(null);setShowCuverieForm(true);}}>+ Nouvelle cuve</button>
                  </div>
                </div>
                {cuvesCuverie.length===0&&(
                  <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                    <div style={{fontSize:"24px",marginBottom:"12px"}}>Aucune cuve de cuverie</div>
                    <div style={{fontSize:"13px",marginBottom:"16px"}}>Ajoutez vos cuves de debourbage et d assemblage.</div>
                  </div>
                )}
                {cuvesCuverie.length>0&&(
                  <div style={{display:"grid",gap:"12px"}}>
                    {cuvesCuverie.map(c=>(
                      <div key={c.id} style={{...s.card,borderLeft:`3px solid ${c.type==="debourbage"?"#185FA5":c.type==="bourbes"?"#8B0000":"#1a7a40"}`}}>
                        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr auto",gap:"16px",alignItems:"center"}}>
                          <div>
                            <div style={{fontWeight:500,color:"#1a1205",fontSize:"14px"}}>{c.nom}{c.isBio&&(parseFloat(c.contenuActuelHL)||0)>0&&<span style={{marginLeft:"6px",fontSize:"10px",background:"#2d6a00",color:"#fff",borderRadius:"3px",padding:"1px 6px",fontWeight:600}}>🌿 BIO</span>}</div>
                            <div style={{fontSize:"11px",color:"#9a8870",marginTop:"2px"}}>
                              <span style={{background:c.type==="debourbage"?"#e8f0fb":c.type==="bourbes"?"#fdd0d0":"#d4f0dd",color:c.type==="debourbage"?"#185FA5":c.type==="bourbes"?"#8B0000":"#1a7a40",borderRadius:"3px",padding:"1px 6px",fontSize:"10px"}}>{c.type==="debourbage"?"Debourbage":c.type==="bourbes"?"Rebêches":"Assemblage"}</span>
                            </div>
                          </div>
                          <div>
                            <div style={s.lbl}>Volume total</div>
                            <div style={{fontWeight:500,color:"#1a1205"}}>{c.volumeHL} HL</div>
                          </div>
                          <div>
                            <div style={s.lbl}>Contenu actuel</div>
                            <div style={{fontWeight:500,color:parseFloat(c.contenuActuelHL)>0?"#8B7355":"#9a8870"}}>{c.contenuActuelHL||"0"} HL</div>
                            {c.notes&&<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic",marginTop:"2px"}}>{c.notes}</div>}
                          </div>
                          <div style={{display:"flex",gap:"6px"}}>
                            <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>setShowCuveHistorique(c.id)}>📄 Historique</button>
                            <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setCuverieForm({nom:c.nom,type:c.type,volumeHL:c.volumeHL,contenuActuelHL:c.contenuActuelHL||"0",notes:c.notes||""});setEditingCuverie(c);setShowCuverieForm(true);}}>Mod.</button>
                            {parseFloat(c.contenuActuelHL)>0&&(
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#c47800",borderColor:"#e8c888"}} onClick={()=>{
                                if(!window.confirm(`Remettre le volume de "${c.nom}" à zéro (actuellement ${c.contenuActuelHL} HL) ?\n\nCeci ne modifie ni ne supprime aucun assemblage, tirage ou mouvement passé — seul le compteur de volume est réinitialisé.`)) return;
                                const updated = {...c, contenuActuelHL:"0", notes:"", isBio:false};
                                setCuvesCuverie(prev=>prev.map(x=>x.id===c.id?updated:x));
                                fbSave("cuvesCuverie", c.id, updated);
                              }}>↺ Remettre à 0</button>
                            )}
                            <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>{if(window.confirm("Supprimer cette cuve ?")){setCuvesCuverie(prev=>prev.filter(x=>x.id!==c.id));fbDelete("cuvesCuverie",c.id);}}}>Sup.</button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {tonneauxTab==="futscuves"&&<div>
            {/* Onglets appellation */}
            <div style={{display:"flex",gap:"6px",marginBottom:"16px",flexWrap:"wrap",overflowX:"auto"}}>
              <button onClick={()=>setFilterAppellation("")}
                style={{padding:"5px 14px",borderRadius:"4px",border:`1px solid ${!filterAppellation?"#8B7355":"#2a2a2c"}`,background:!filterAppellation?"#fce8a8":"transparent",color:!filterAppellation?"#2C3E50":"#7a6840",fontSize:"12px",cursor:"pointer",fontFamily:"inherit"}}>
                Tous ({tonneaux.length})
              </button>
              {allAppellations.map(key=>{
                const apc=getApc(key);
                const count=tonneaux.filter(t=>t.appellation===key).length;
                if(count===0) return null;
                const active=filterAppellation===key;
                return (
                  <button key={key} onClick={()=>setFilterAppellation(active?"":key)}
                    style={{padding:"5px 14px",borderRadius:"4px",border:`1px solid ${active?apc.color:apc.border}`,background:active?apc.bg:"transparent",color:active?apc.color:"#7a6840",fontSize:"12px",cursor:"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",gap:"5px"}}>
                    <span style={{width:"7px",height:"7px",borderRadius:"50%",background:apc.color,display:"inline-block"}}/>
                    {apc.label} ({count})
                  </button>
                );
              })}
            </div>
            <div style={{display:"flex",gap:"10px",marginBottom:"14px",alignItems:"center"}}>
              <input style={{...s.inp,maxWidth:"220px"}} placeholder="Recherche fût ou cuvée..." value={searchFut} onChange={e=>setSearchFut(e.target.value)}/>
              <select style={{...s.sel,maxWidth:"200px"}} value={filterDenom} onChange={e=>setFilterDenom(e.target.value)}>
                <option value="">Toutes les cuvées</option>
                {[...new Set(filteredTonneaux.map(t=>t.denomination))].sort().map(d=><option key={d} value={d}>{d}</option>)}
              </select>
              <div style={{display:"flex",gap:"4px"}}>
                {[["","Tous"],["actif","Actifs"],["vide","Vides"]].map(([val,lbl])=>(
                  <button key={val} onClick={()=>setFilterStatut(val)} style={{padding:"3px 10px",borderRadius:"4px",border:`0.5px solid ${filterStatut===val?"#8B7355":"#d4c4a0"}`,background:filterStatut===val?"#f5e8cc":"transparent",color:filterStatut===val?"#2C3E50":"#9a8870",fontSize:"11px",cursor:"pointer"}}>{lbl}</button>
                ))}
              </div>
              <span style={{color:"#8a7248",fontSize:"11px",marginLeft:"auto"}}>{filteredTonneaux.length} fûts</span>
              <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={exportTonneauxPDF}>↓ PDF</button>
              <button style={{...s.ghostSm,fontSize:"10px",color:"#2d6a00",borderColor:"#7ab848"}} onClick={exportTonneauxCSV}>↓ CSV</button>
              <button style={{...s.ghostSm,fontSize:"10px",color:"#185FA5",borderColor:"#8fb3dd"}} onClick={()=>setImportTrac({etape:"choix",annee:String(new Date().getFullYear()-1),remplacer:false,nommer:true,filtre:"tous"})}>↑ Importer traçabilité (Excel)</button>
              <button style={s.btnSm} onClick={()=>{setFutForm(EMPTY_FUT);setEditingFut(null);setShowFutForm(true);}}>
                <i className="ti ti-plus" style={{marginRight:"3px"}}/>Ajouter
              </button>
            </div>
            {importTrac&&(()=>{
              const it = importTrac;
              const an = it.analyse;
              const res = an?.resultat||[];
              const trouves = res.filter(r=>r.trouve), absents = res.filter(r=>!r.trouve);
              const diff = (actuel, nouveau) => nouveau && actuel!==nouveau;
              const lignesAff = res.filter(r=> it.filtre==="absents" ? !r.trouve : it.filtre==="changements" ? (r.trouve && (
                ["tonnelier","grain","chauffe","anneeFut"].some(k=>diff(r.t[k],r[k]) && (it.remplacer||!r.t[k])) || (it.nommer&&r.den&&r.camp&&r.camp.nom!==r.den))) : true);
              return (
                <div style={{...s.card,marginBottom:"14px",borderLeft:"3px solid #185FA5"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:"8px",flexWrap:"wrap"}}>
                    <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50"}}>Importer un fichier de traçabilité (Excel)</div>
                    <button style={s.ghostSm} onClick={()=>setImportTrac(null)}>Fermer</button>
                  </div>
                  <div style={{fontSize:"11px",color:"#9a8870",margin:"4px 0 10px"}}>Colonnes : N° FUT, DENOMINATION, MARQUE, ANNEE, GRAIN, CHAUFFE. Le rapprochement se fait sur le n° de fût. Fichier « Traçabilité 2025 » = <b>campagne 2025</b> : des vendanges 2025 à la veille des vendanges 2026. La dénomination devient le nom du vin de la campagne, et les notes de dégustation de cette période y sont rattachées. Vous pouvez importer plusieurs années, dans n'importe quel ordre. Rien n'est enregistré avant de cliquer sur « Appliquer ».</div>
                  <div style={{display:"flex",gap:"10px",alignItems:"flex-end",flexWrap:"wrap"}}>
                    <div><div style={s.lbl}>Campagne du fichier</div><input style={{...s.inp,width:"90px"}} value={it.annee} onChange={e=>setImportTrac(x=>({...x,annee:e.target.value,analyse:null,etape:"choix"}))}/></div>
                    <label style={{...s.btnSm,cursor:"pointer"}}>
                      {it.chargement?"Lecture…":"Choisir le fichier Excel"}
                      <input type="file" accept=".xlsx" style={{display:"none"}} onChange={async e=>{
                        const f=e.target.files[0]; e.target.value=""; if(!f) return;
                        const anFichier = (f.name.match(/20\d\d/)||[])[0];
                        const annee = anFichier || it.annee;
                        setImportTrac(x=>({...x,chargement:true,annee}));
                        try { const analyse = await analyserImportTracabilite(f, annee); setImportTrac(x=>({...x,chargement:false,analyse,nomFichier:f.name,etape:"apercu"})); }
                        catch(err){ setImportTrac(x=>({...x,chargement:false})); alert("Lecture impossible : "+(err?.message||err)); }
                      }}/>
                    </label>
                    {an&&<span style={{fontSize:"12px",color:"#2C3E50"}}>{it.nomFichier} · <b>{trouves.length}</b> fût(s) reconnu(s) · <span style={{color:absents.length?"#c47800":"#2d6a00"}}>{absents.length} non trouvé(s)</span></span>}
                  </div>
                  {an&&(<>
                    <div style={{display:"flex",gap:"14px",alignItems:"center",flexWrap:"wrap",margin:"12px 0 8px"}}>
                      <label style={{fontSize:"12px",display:"flex",gap:"5px",alignItems:"center",cursor:"pointer"}}><input type="checkbox" checked={it.nommer} onChange={e=>setImportTrac(x=>({...x,nommer:e.target.checked}))}/> Nommer les vins de la campagne {an.annee} (rattache les notes)</label>
                      <label style={{fontSize:"12px",display:"flex",gap:"5px",alignItems:"center",cursor:"pointer"}}><input type="checkbox" checked={it.remplacer} onChange={e=>setImportTrac(x=>({...x,remplacer:e.target.checked}))}/> Remplacer les valeurs déjà renseignées (sinon : compléter seulement les vides)</label>
                      {an.colNote&&(()=>{ const {du,au}=periodeVendange(an.annee); const sess = it.sessionNotes??`Campagne ${an.annee} (fichier de traçabilité)`; const dt = it.dateNotes??`${parseInt(an.annee)+1}-03-01`; const horsPeriode = dt<du || dt>au;
                        return (
                        <div style={{width:"100%",display:"flex",gap:"10px",alignItems:"flex-end",flexWrap:"wrap",background:"#eef4ea",borderRadius:"6px",padding:"8px 10px"}}>
                          <label style={{fontSize:"12px",display:"flex",gap:"5px",alignItems:"center",cursor:"pointer"}}><input type="checkbox" checked={it.notes??true} onChange={e=>setImportTrac(x=>({...x,notes:e.target.checked}))}/> Importer la colonne « {an.colNote} » comme notes de dégustation ({res.filter(r=>r.trouve&&r.note!=null).length})</label>
                          <div><div style={s.lbl}>Nom de la session</div><input style={{...s.inp,width:"230px"}} value={sess} onChange={e=>setImportTrac(x=>({...x,sessionNotes:e.target.value}))}/></div>
                          <div><div style={s.lbl}>Date de la dégustation</div><input type="date" style={{...s.inp,width:"150px",...(horsPeriode?{borderColor:"#cc2222"}:{})}} value={dt} onChange={e=>setImportTrac(x=>({...x,dateNotes:e.target.value}))}/></div>
                          <span style={{fontSize:"10px",color:horsPeriode?"#cc2222":"#6a5838",paddingBottom:"8px"}}>{horsPeriode?`La date doit être entre le ${fmt(du)} et le ${fmt(au)} pour être rattachée à la campagne ${an.annee}.`:"Mettez la vraie date de la dégustation si vous la connaissez."}</span>
                        </div>); })()}
                      <select style={{...s.sel,maxWidth:"200px"}} value={it.filtre} onChange={e=>setImportTrac(x=>({...x,filtre:e.target.value}))}>
                        <option value="tous">Toutes les lignes ({res.length})</option>
                        <option value="changements">Seulement les changements</option>
                        <option value="absents">Fûts non trouvés ({absents.length})</option>
                      </select>
                      <button style={{...s.btn,marginLeft:"auto"}} onClick={()=>{
                        const {du,au}=periodeVendange(an.annee); const dt = it.dateNotes??`${parseInt(an.annee)+1}-03-01`;
                        if(an.colNote && (it.notes??true) && (dt<du||dt>au)) return alert(`La date des notes doit être entre le ${fmt(du)} et le ${fmt(au)}.`);
                        appliquerImportTracabilite(an,{remplacer:it.remplacer,nommer:it.nommer,notes:an.colNote&&(it.notes??true),sessionNotes:(it.sessionNotes??`Campagne ${an.annee} (fichier de traçabilité)`).trim()||`Campagne ${an.annee} (fichier de traçabilité)`,dateNotes:dt});
                      }}>Appliquer</button>
                    </div>
                    <div style={{maxHeight:"420px",overflow:"auto",border:"0.5px solid #e0d4bc",borderRadius:"6px"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"11px"}}>
                        <thead style={{position:"sticky",top:0,background:"#F0EDE8"}}><tr>
                          {["N° fût","Vin de la campagne "+an.annee+" (fichier → fût)",`Notes de la campagne ${an.annee}`,...(an.colNote?["Note fichier"]:[]),"Tonnelier","Année fût","Grain","Chauffe","Section du fichier"].map(h=><th key={h} style={{textAlign:"left",padding:"6px 8px",fontSize:"9px",textTransform:"uppercase",letterSpacing:"0.05em",color:"#8a7248"}}>{h}</th>)}
                        </tr></thead>
                        <tbody>
                          {lignesAff.map(r=>{
                            const cel = (k) => {
                              if(!r.trouve) return <span style={{color:"#6a5838"}}>{r[k]||"-"}</span>;
                              const a=r.t[k]||"", n=r[k]||"";
                              if(!n) return <span style={{color:"#9a8870"}}>{a||"-"}</span>;
                              if(a===n) return <span style={{color:"#6a5838"}}>{a}</span>;
                              const applique = it.remplacer || !a;
                              return <span>{a&&<span style={{textDecoration:applique?"line-through":"none",color:"#9a8870"}}>{a}</span>}{a&&" "}<b style={{color:applique?"#185FA5":"#c47800"}} title={applique?"sera enregistré":"déjà renseigné : conservé (cochez « Remplacer »)"}>{applique?"→ ":"≠ "}{n}</b></span>;
                            };
                            return (
                              <tr key={r.cle} style={{borderTop:"0.5px solid #eee4d0",background:r.trouve?"transparent":"#fdf3e3"}}>
                                <td style={{padding:"5px 8px",fontFamily:"monospace",fontWeight:700,color:r.trouve?"#8B7355":"#c47800"}}>{r.id}{!r.trouve&&<div style={{fontSize:"9px",fontWeight:400}}>non trouvé</div>}</td>
                                <td style={{padding:"5px 8px",maxWidth:"280px"}}>
                                  {!r.den ? <span style={{color:"#9a8870"}}>{r.denBrute?`(${r.denBrute} — section non utilisée pour le nom)`:"-"}</span>
                                    : !r.trouve ? r.den
                                    : !r.camp ? <span>{r.den} <span style={{color:"#c47800"}}>(aucune campagne en {an.annee})</span></span>
                                    : (r.camp.nom===r.den || r.equivalent) ? <span style={{color:"#6a5838"}}>{r.camp.nom} ✓</span>
                                    : <span><span style={{color:"#9a8870"}}>{r.camp.identifie?r.camp.nom:"non identifié"}</span> <b style={{color:it.nommer&&(it.remplacer||!(r.t.vinsNommes||[]).some(v=>String(v.millesime)===String(an.annee)))?"#185FA5":"#c47800"}}>→ {r.den}</b></span>}
                                </td>
                                <td style={{padding:"5px 8px",textAlign:"center",color:"#6a5838"}}>{r.trouve?r.nbNotesY:"-"}</td>
                                {an.colNote&&<td style={{padding:"5px 8px",textAlign:"center",fontFamily:"monospace",fontWeight:600,color:r.note!=null?"#2d6a00":"#9a8870"}} title={r.noteBrute}>{r.note!=null?r.note:(r.noteBrute?`(${r.noteBrute})`:"-")}</td>}
                                <td style={{padding:"5px 8px"}}>{cel("tonnelier")}</td>
                                <td style={{padding:"5px 8px"}}>{cel("anneeFut")}</td>
                                <td style={{padding:"5px 8px"}}>{cel("grain")}</td>
                                <td style={{padding:"5px 8px"}}>{cel("chauffe")}</td>
                                <td style={{padding:"5px 8px",color:"#9a8870",fontSize:"10px"}}>{r.sections.join(" + ")}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div style={{fontSize:"10px",color:"#9a8870",marginTop:"6px"}}><b style={{color:"#185FA5"}}>→ bleu</b> : sera enregistré · <b style={{color:"#c47800"}}>≠ orange</b> : différent mais conservé (cochez « Remplacer ») · harmonisation automatique : FF → Francois Frère, majuscules des tonneliers, Vosge → Vosges, Ahphrodite → Aphrodite.</div>
                  </>)}
                </div>
              );
            })()}
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))",gap:"8px"}}>
              {filteredTonneaux.map(t=><FutCard key={t.id} t={t}/>)}
            </div>
            </div>}
          </div>
        )}


        {/* -- VENDANGES -- */}
        {view==="vendanges" && (
          <div style={{display:"grid",gridTemplateColumns:"clamp(200px,1fr,1fr) clamp(200px,260px,30vw)",gap:"16px",alignItems:"start"}}>

            {/* Colonne principale */}
            <div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"14px"}}>
                <div style={{fontSize:"13px",color:"#7a6840"}}>{vendanges.length} entree(s) de vendange</div>
                <button style={s.btn} onClick={()=>{setVendangeForm(VENDANGE_EMPTY);setEditingVendange(null);setShowVendangeForm(true);}}>
                  + Nouvelle entree
                </button>
              </div>

              {/* Filtre par campagne */}
              {[...new Set(vendanges.map(v=>v.annee))].length>1&&(
                <div style={{display:"flex",gap:"6px",marginBottom:"16px",flexWrap:"wrap",alignItems:"center"}}>
                  <span style={{fontSize:"10px",letterSpacing:"0.1em",textTransform:"uppercase",color:"#9a8870",fontFamily:"monospace",marginRight:"4px"}}>Campagne :</span>
                  <button onClick={()=>setFilterVendangeAn("")}
                    style={{padding:"4px 12px",borderRadius:"4px",border:`0.5px solid ${!filterVendangeAn?"#8B7355":"#d4c4a0"}`,background:!filterVendangeAn?"#f5e8cc":"transparent",color:!filterVendangeAn?"#2C3E50":"#9a8870",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}>
                    Toutes
                  </button>
                  {[...new Set(vendanges.map(v=>v.annee))].sort().reverse().map(an=>(
                    <button key={an} onClick={()=>setFilterVendangeAn(an)}
                      style={{padding:"4px 12px",borderRadius:"4px",border:`0.5px solid ${filterVendangeAn===an?"#2d6a00":"#d4c4a0"}`,background:filterVendangeAn===an?"#d4edc0":"transparent",color:filterVendangeAn===an?"#2d6a00":"#9a8870",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}>
                      {an} ({vendanges.filter(v=>v.annee===an).length})
                    </button>
                  ))}
                </div>
              )}

              {vendanges.length===0&&(
                <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                  <div style={{fontSize:"13px",marginBottom:"16px"}}>Aucune vendange enregistree. Commencez par creer vos parcelles puis saisissez les apports.</div>
                  <button style={s.btn} onClick={()=>{setVendangeForm(VENDANGE_EMPTY);setEditingVendange(null);setShowVendangeForm(true);}}>+ Premiere entree</button>
                </div>
              )}

              {/* Grouper par annee */}
              {[...new Set(vendanges.map(v=>v.annee))].sort().reverse().filter(an=>!filterVendangeAn||an===filterVendangeAn).map(annee=>{
                const vAnnee = vendanges.filter(v=>v.annee===annee);
                const volTotal = vAnnee.reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                return (
                  <div key={annee} style={{marginBottom:"20px"}}>
                    <div style={{display:"flex",alignItems:"center",gap:"10px",marginBottom:"10px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#2C3E50"}}>Campagne {annee}</div>
                      <div style={{flex:1,height:"0.5px",background:"#d4c4a0"}}/>
                      {isCampagneClosed(annee)?(
                        <span style={{fontSize:"10px",background:"#fde8e8",color:"#cc2222",border:"0.5px solid #f0b4b4",borderRadius:"4px",padding:"2px 8px",fontWeight:500}}>Clôturée</span>
                      ):(
                        <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>cloturerCampagne(annee)}>Clôturer</button>
                      )}
                      {isCampagneClosed(annee)&&<button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>rouvrirCampagne(annee)}>Rouvrir</button>}
                      <button style={{...s.ghostSm,fontSize:"10px",color:"#2d6a00",borderColor:"#7ab848"}} onClick={()=>exportVendangeCSV(annee,vAnnee)}>↓ CSV</button>
                      <select style={{...s.sel,fontSize:"10px",padding:"4px 6px",width:"140px"}} value={pdfDestFilter} onChange={e=>{setPdfDestFilter(e.target.value);setPdfClientFilter("");}}>
                        <option value="">Toutes destinations</option>
                        <option value="maison">Maison</option>
                        <option value="negoce">Négoce</option>
                        <option value="prestation">Prestation</option>
                      </select>
                      {(pdfDestFilter==="prestation"||pdfDestFilter==="negoce")&&(
                        <select style={{...s.sel,fontSize:"10px",padding:"4px 6px",width:"150px"}} value={pdfClientFilter} onChange={e=>setPdfClientFilter(e.target.value)}>
                          <option value="">{pdfDestFilter==="negoce"?"Tous les négociants":"Tous les clients"}</option>
                          {pdfDestFilter==="prestation"
                            ? [...new Set(vAnnee.filter(v=>v.destinationMarc==="prestation"&&v.clientPrestation).map(v=>v.clientPrestation))].sort().map(c=><option key={c} value={c}>{c}</option>)
                            : [...new Set(vAnnee.filter(v=>(v.destinationMarc==="negoce_total"||v.destinationMarc==="negoce_partiel")&&v.clientNegoce).map(v=>v.clientNegoce))].sort().map(c=><option key={c} value={c}>{c}</option>)
                          }
                        </select>
                      )}
                      <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportVendangePDF(annee,vAnnee,pdfDestFilter,pdfClientFilter)}>↓ PDF</button>
                      <div style={{display:"flex",gap:"12px",fontSize:"11px",color:"#9a8870",fontFamily:"monospace"}}>
                        <span>{vAnnee.length} apport(s)</span>
                        <span style={{color:"#2d6a00",fontWeight:500}}>{volTotal.toLocaleString()} kg</span>
                        {vAnnee.filter(v=>v.numeroMarc).length>0&&(
                          <span>{[...new Set(vAnnee.map(v=>v.numeroMarc).filter(Boolean))].sort().length} Marc(s)</span>
                        )}
                      </div>
                    </div>
                    {/* Recap rendement campagne */}
                    {(()=>{
                      const kgRecoltes = vAnnee.filter(v=>v.destinationMarc!=="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                const kgPrestation = vAnnee.filter(v=>v.destinationMarc==="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                      const kgMaison = vAnnee.filter(v=>!v.destinationMarc||v.destinationMarc==="maison").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                        + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0),0);
                      const kgNegoce = vAnnee.filter(v=>v.destinationMarc==="negoce_total").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                        + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.kgVendusNegoce)||0),0);
                      const rendAnnee = rendementsAnnuels.find(r=>r.annee===annee);
                      const surfTotale = parseFloat(rendAnnee?.surface)||rendAnnee?.surfaceSnapshot||parcelles.filter(p=>statutParcelle(p)==="production").reduce((s,p)=>s+(parseFloat(p.surface)||0),0);
                      const kgHaReel = surfTotale>0 ? Math.round(kgRecoltes/surfTotale) : 0;
                      const kgHaAutorise = rendAnnee ? parseFloat(rendAnnee.rendementAutorise)||0 : 0;
                      const enRI = kgHaAutorise>0 && kgHaReel>kgHaAutorise;
                      const hlRecoltes = vAnnee.filter(v=>v.destinationMarc!=="prestation").reduce((s,v)=>s+(parseFloat(v.volumeHL)||0),0);
                      const hlPrestation = vAnnee.filter(v=>v.destinationMarc==="prestation").reduce((s,v)=>s+(parseFloat(v.volumeHL)||0),0);
                      const propNegoce = (v) => { const kg=parseFloat(v.poidsMarcKg)||0, kgN=parseFloat(v.kgVendusNegoce)||0; return kg>0?kgN/kg:0; };
                      const hlMaison = vAnnee.filter(v=>!v.destinationMarc||v.destinationMarc==="maison").reduce((s,v)=>s+(parseFloat(v.volumeHL)||0),0)
                        + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.volumeHL)||0)*(1-propNegoce(v)),0);
                      const hlNegoce = vAnnee.filter(v=>v.destinationMarc==="negoce_total").reduce((s,v)=>s+(parseFloat(v.volumeHL)||0),0)
                        + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.volumeHL)||0)*propNegoce(v),0);
                      return (
                        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))",gap:"8px",marginBottom:"12px"}}>
                          <div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Total recolte</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#1a1205"}}>{kgRecoltes.toLocaleString()} kg</div>
                            <div style={{fontSize:"11px",color:"#9a8870"}}>≈ {hlRecoltes.toFixed(2)} HL</div>
                          </div>
                          <div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Conserve maison</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#2d6a00"}}>{Math.round(kgMaison).toLocaleString()} kg</div>
                            <div style={{fontSize:"11px",color:"#9a8870"}}>≈ {hlMaison.toFixed(2)} HL</div>
                          </div>
                          <div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Vendu negoce</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#c47800"}}>{Math.round(kgNegoce).toLocaleString()} kg</div>
                            <div style={{fontSize:"11px",color:"#9a8870"}}>≈ {hlNegoce.toFixed(2)} HL</div>
                          </div>
                          {kgPrestation>0&&<div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Prestation pressurage</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#185FA5"}}>{Math.round(kgPrestation).toLocaleString()} kg</div>
                            <div style={{fontSize:"11px",color:"#9a8870"}}>≈ {hlPrestation.toFixed(2)} HL</div>
                          </div>}

                          {surfTotale>0&&<div style={{...s.card,padding:"10px",background:enRI?"#fde8e8":"transparent"}}>
                            <div style={s.lbl}>kg/ha {kgHaAutorise>0?"vs "+kgHaAutorise+" autorise":""}</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:enRI?"#cc2222":"#1a1205"}}>{kgHaReel.toLocaleString()} kg/ha</div>
                            {enRI&&<div style={{fontSize:"10px",color:"#cc2222",fontWeight:500}}>Section RI +{(kgHaReel-kgHaAutorise).toLocaleString()} kg/ha</div>}
                          </div>}
                        </div>
                      );
                    })()}

                    {[...vAnnee].sort((a,b)=>new Date(b.date+"T"+(b.heure||"00:00"))-new Date(a.date+"T"+(a.heure||"00:00"))).map(v=>{
                      const parc = parcelles.find(p=>p.id===v.parcelleId);
                      const parcs = (v.parcelleIds&&v.parcelleIds.length>0) ? v.parcelleIds.map(id=>parcelles.find(p=>p.id===id)).filter(Boolean) : (parc?[parc]:[]);
                      return (
                        <div key={v.id} style={{...s.card,marginBottom:"10px",borderLeft:`3px solid ${v.destinationMarc==="prestation"?"#185FA5":v.destinationMarc&&v.destinationMarc!=="maison"?"#c47800":"#2d6a00"}`,background:v.destinationMarc==="prestation"?"#dde4ed":"white"}}>
                          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:"12px",marginBottom:"8px"}}>
                            <div>
                              <div style={{display:"flex",alignItems:"center",gap:"8px",marginBottom:"4px"}}>
                                {v.numeroMarc&&<span style={{background:"#2C3E50",color:"#fff",borderRadius:"5px",padding:"2px 10px",fontSize:"13px",fontWeight:700,fontFamily:"monospace",letterSpacing:"0.03em"}}>Marc {v.numeroMarc}</span>}
                                {isBioVendange(v)&&<span style={{fontSize:"11px",background:"#2d6a00",color:"#fff",borderRadius:"4px",padding:"2px 8px",fontWeight:600}}>🌿 BIO</span>}
                                {cepageUniqueVendange(v)&&<span style={{fontSize:"11px",background:cepageUniqueVendange(v).toLowerCase()==="chardonnay"?"#e8c840":"#eef1f4",color:cepageUniqueVendange(v).toLowerCase()==="chardonnay"?"#5a4a00":"#4A6274",borderRadius:"4px",padding:"2px 8px",fontWeight:600}}>🍇 100% {cepageUniqueVendange(v)}</span>}
                                {v.declasseNonBio&&<span style={{fontSize:"11px",background:"#fde8e8",color:"#8B0000",border:"0.5px solid #f0b4b4",borderRadius:"4px",padding:"2px 8px",fontWeight:600}}>🚫 Déclassé non BIO</span>}
                                {v.typePressoir&&<span style={{fontSize:"11px",background:"#eef1f4",color:"#4A6274",border:"0.5px solid #b8c4cc",borderRadius:"4px",padding:"2px 8px",fontWeight:500}}>{v.typePressoir==="pai"?"PAI":"Pressoir traditionnel"}</span>}
                                {v.presseAilleurs&&<span style={{fontSize:"11px",background:"#fff3cd",color:"#8B6000",border:"0.5px solid #ffc107",borderRadius:"4px",padding:"2px 8px",fontWeight:500}}>🚚 Pressé ailleurs{v.lieuPressurage?" — "+v.lieuPressurage:""}</span>}
                              </div>
                              {v.cuveeCreee&&<div style={{fontWeight:600,color:"#2C3E50",fontSize:"14px",marginBottom:"2px"}}>{v.cuveeCreee}</div>}
                              <div style={{display:"flex",alignItems:"center",gap:"8px",marginBottom:"2px"}}>
                                <div style={{fontWeight:500,color:"#1a1205",fontSize:"13px"}}>{parcs.length>0?parcs.map(p=>p.nom).join(" + "):"Parcelle inconnue"}</div>
                              </div>
                              <div style={{display:"flex",alignItems:"center",gap:"5px",marginBottom:"2px"}}>
                                {parc?.certification&&(
                                  <span style={{fontSize:"10px",padding:"1px 5px",borderRadius:"3px",fontFamily:"monospace",fontWeight:500,
                                    background:parc.certification==="BIO"?"#d4edc0":parc.certification==="NON BIO"?"#ede5d4":"#E8E0D0",
                                    color:parc.certification==="BIO"?"#2d6a00":parc.certification==="NON BIO"?"#5f5e5a":"#8b5e0a"}}>
                                    {parc.certification}
                                  </span>
                                )}
                                <span style={{fontSize:"11px",color:"#9a8870"}}>{(()=>{ const ids=v.parcelleIds&&v.parcelleIds.length>0?v.parcelleIds:[v.parcelleId]; const cepages=[...new Set(ids.map(id=>parcelles.find(p=>p.id===id)?.cepage).filter(Boolean))].join(" + "); return cepages||(parc?.cepage||""); })()}{parc?.commune?` - ${parc.commune}`:""}</span>
                              </div>
                              <div style={{fontSize:"11px",color:"#7a6840",marginTop:"3px"}}>{fmt(v.date)}{v.heure?" - "+v.heure:""} - {v.operateur}</div>
                            </div>
                            <div>
                              <div style={s.lbl}>Volume recolte</div>
                              {v.poidsMarcKg&&<div style={{fontSize:"18px",fontWeight:500,color:"#2d6a00"}}>{parseInt(v.poidsMarcKg).toLocaleString()} kg</div>}
                              {v.volumeHL&&<div style={{fontSize:"13px",color:"#2d6a00"}}>{v.volumeHL} HL</div>}
                              {v.destinationMarc&&v.destinationMarc!=="maison"&&<div style={{fontSize:"11px",color:v.destinationMarc==="prestation"?"#185FA5":"#c47800",fontWeight:v.destinationMarc==="prestation"?600:400,marginTop:"3px"}}>{v.destinationMarc==="prestation"?"🔄 Prestation"+(v.clientPrestation?" — "+v.clientPrestation:""):(v.destinationMarc==="negoce_total"?"Negoce total":"Negoce partiel")+(v.clientNegoce?" — "+v.clientNegoce:"")}{v.kgVendusNegoce?" - "+parseInt(v.kgVendusNegoce).toLocaleString()+" kg":""}{v.kgPrestation?" - "+parseInt(v.kgPrestation).toLocaleString()+" kg":""}{v.numeroDAE?" - DAE: "+v.numeroDAE:""}</div>}
                            </div>
                            <div>
                              <div style={s.lbl}>Cuves destination</div>
                              {v.cuveTailleId&&<div style={{fontSize:"12px",color:"#6a5838"}}>Taille : <strong>{cuvesCuverie.find(c=>c.id===v.cuveTailleId)?.nom||v.cuveTailleId}</strong>{v.volumeTaille&&<span style={{color:"#9a8870"}}> - {v.volumeTaille} HL</span>}</div>}
                              {v.cuveCuveeId&&<div style={{fontSize:"12px",color:"#6a5838"}}>Cuvee A : <strong>{cuvesCuverie.find(c=>c.id===v.cuveCuveeId)?.nom||v.cuveCuveeId}</strong>{v.volumeCuvee&&<span style={{color:"#9a8870"}}> - {v.volumeCuvee} HL</span>}</div>}
                              {v.cuveCuveeBId&&<div style={{fontSize:"12px",color:"#6a5838"}}>Cuvee B : <strong>{cuvesCuverie.find(c=>c.id===v.cuveCuveeBId)?.nom||v.cuveCuveeBId}</strong>{v.volumeCuveeB&&<span style={{color:"#9a8870"}}> - {v.volumeCuveeB} HL</span>}</div>}
                              {v.cuveBourbesId&&<div style={{fontSize:"12px",color:"#8B0000"}}>Rebêches : <strong>{cuvesCuverie.find(c=>c.id===v.cuveBourbesId)?.nom||v.cuveBourbesId}</strong>{v.volumeBourbes&&<span style={{color:"#9a8870"}}> - {v.volumeBourbes} HL</span>}</div>}
                              {!v.cuveTailleId&&!v.cuveCuveeId&&<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic"}}>Non renseigne</div>}
                            </div>
                            <div>
                              <div style={s.lbl}>Analyses</div>
                              {v.degreePotentiel&&<div style={{fontSize:"12px",color:"#6a5838"}}>Degre : <strong>{v.degreePotentiel}%</strong></div>}
                              {v.acidite&&<div style={{fontSize:"12px",color:"#6a5838"}}>Acidite : <strong>{v.acidite} g/L</strong></div>}
                              {v.so2&&<div style={{fontSize:"12px",color:"#6a5838"}}>SO2 : <strong>{v.so2} mg/L</strong></div>}
                              {v.ph&&<div style={{fontSize:"12px",color:"#6a5838"}}>pH : <strong>{v.ph}</strong></div>}
                            </div>
                            <div style={{display:"none"}}>
                              <div style={s.lbl}>Cuve reception</div>
                              {(v.cuveReception||v.nouvelleCuveNom)?(
                                <div style={{display:"inline-flex",alignItems:"center",background:"#eeedfe",color:"#533AB7",border:"0.5px solid #534ab744",borderRadius:"4px",padding:"2px 10px",fontFamily:"monospace",fontSize:"12px",fontWeight:500}}>
                                  {v.cuveReception||v.nouvelleCuveNom}
                                </div>
                              ):<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic"}}>Non definie</div>}
                            </div>
                          </div>
                          {v.produitsAjoutes?.length>0&&(
                            <div style={{borderTop:"0.5px solid #ede5d4",paddingTop:"8px",marginTop:"4px"}}>
                              <div style={{...s.lbl,marginBottom:"5px"}}>Produits ajoutes</div>
                              <div style={{display:"flex",gap:"6px",flexWrap:"wrap"}}>
                                {v.produitsAjoutes.map(p=>(
                                  <div key={p.id} style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"4px",padding:"3px 10px",fontSize:"11px",color:"#2C3E50"}}>
                                    <strong>{p.nom}</strong>{p.dose?` - ${p.dose}`:""}{p.lot?` (Lot: ${p.lot})`:""}{p.date?` - ${fmt(p.date)}`:""}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {v.observations&&<div style={{borderTop:"0.5px solid #ede5d4",paddingTop:"6px",marginTop:"6px",fontSize:"12px",color:"#6a5838"}}>📝 {v.observations}</div>}
                          <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",marginTop:"8px"}}>
                            <button style={{...s.ghostSm}} onClick={()=>openEditVendange(v)}>Modifier</button>
                            <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}}
                              onClick={()=>{if(window.confirm("Supprimer cet apport ?")) {
  setVendanges(prev=>prev.filter(x=>x.id!==v.id));
  deleteVendangeFb(v.id);
  // Deduire les volumes des cuves cuverie
  const updates = [
    {id:v.cuveTailleId, vol:v.volumeTaille},
    {id:v.cuveCuveeId, vol:v.volumeCuvee},
    {id:v.cuveCuveeBId, vol:v.volumeCuveeB},
    {id:v.cuveBourbesId, vol:v.volumeBourbes},
  ].filter(u=>u.id&&u.vol&&parseFloat(u.vol)>0);
  if(updates.length>0) {
    setCuvesCuverie(prev=>{
      const next = prev.map(c=>{
        const u = updates.find(u=>u.id===c.id);
        if(u) {
          const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(parseFloat(u.vol)||0));
          fbSave("cuvesCuverie", c.id, updated);
          return updated;
        }
        return c;
      });
      return next;
    });
  }
}}}>
                              Supprimer
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
            <div style={{gridColumn:"1 / -1"}}>{renderFacturesOeno("vendanges", filterVendangeAn)}</div>
          </div>
        )}

        {/* -- STOCK -- */}
        {view==="stock" && (()=>{
          const now = new Date();
          const lots = [...stockBouteilles].sort((a,b)=>new Date(a.dateTirage)-new Date(b.dateTirage)).map(l=>({...l,
            mois: l.dateTirage ? Math.floor((now-new Date(l.dateTirage))/(1000*60*60*24*30.5)) : 0
          }));
          const lotsFiltre = lots.filter(l=>{
            if(stockTab==="champagne" && ["coteaux_blanc","coteaux_rouge","ratafia"].includes(l.typeProduit)) return false;
            if(stockTab!=="champagne" && (l.typeProduit||"champagne")!==stockTab) return false;
            if(filterStockCuvee && !l.cuvee.toLowerCase().includes(filterStockCuvee.toLowerCase())) return false;
            if(filterStockLieu && l.lieu!==filterStockLieu) return false;
            if(filterStockStatut && l.statut!==filterStockStatut) return false;
            if(filterStockFormat && stockTab==="champagne" && (l.format||"75cl")!==filterStockFormat) return false;
            if(filterStock15==="moins15" && l.mois>=15) return false;
            if(filterStock15==="plus15" && l.mois<15) return false;
            if(filterStockBio==="bio" && !l.isBio) return false;
            if(filterStockBio==="nonbio" && l.isBio) return false;
            return true;
          });
          // Fusion pour Habille CRD et Habille Export uniquement
          const fusionMap = {};
          lotsFiltre.forEach(l=>{
            const shouldFuse = l.statut==="Habille CRD" || l.statut==="Habille Export";
            const k = shouldFuse ? l.cuvee+"|"+l.lot+"|"+l.statut : l.id;
            if(!fusionMap[k]) fusionMap[k] = {...l, _ids:[l.id], qteActuelle:parseInt(l.qteActuelle)||0};
            else { fusionMap[k].qteActuelle += parseInt(l.qteActuelle)||0; fusionMap[k]._ids.push(l.id); }
          });
          const lotsFusionnes = Object.values(fusionMap);

          const total = lots.reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
          const moins15 = lots.filter(l=>l.mois<15).reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
          const plus15 = lots.filter(l=>l.mois>=15).reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
          const alertes = lots.filter(l=>l.mois>=14&&!l.passage15).length;
          return (
            <div>
              {/* 1. KPIs */}
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:"12px",marginBottom:"20px"}}>
                {[
                  {lbl:"Total en stock",val:total+" btl",sub:"tous formats",col:"#8B7355"},
                  {lbl:"< 15 mois",val:moins15+" btl",sub:"non commercialisables",col:"#cc2222"},
                  {lbl:"> 15 mois",val:plus15+" btl",sub:"commercialisables",col:"#1a7a40"},
                  {lbl:"Alertes 15 mois",val:alertes+" lot(s)",sub:"passent le cap ce mois",col:"#c47800"},
                ].map((k,i)=>(
                  <div key={i} style={s.card}>
                    <div style={s.lbl}>{k.lbl}</div>
                    <div style={{fontSize:"24px",fontWeight:500,color:k.col}}>{k.val}</div>
                    <div style={{fontSize:"11px",color:"#9a8870",marginTop:"3px"}}>{k.sub}</div>
                  </div>
                ))}
              </div>

              <div style={{display:"flex",gap:"8px",marginBottom:"12px",justifyContent:"flex-end"}}>
                <button style={{...s.ghostSm,fontSize:"10px",color:"#2d6a00",borderColor:"#7ab848"}} onClick={exportStockCSV}>↓ CSV</button>
                <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={exportStockPDF}>↓ PDF</button>
              </div>
              {/* Onglets type produit */}
              <div style={{display:"flex",gap:"4px",marginBottom:"16px",borderBottom:"1px solid #d4c4a0",paddingBottom:"0"}}>
                {[["champagne","Champagne"],["coteaux_blanc","Coteaux Blanc"],["coteaux_rouge","Coteaux Rouge"],["ratafia","Ratafia"]].map(([key,lbl])=>(
                  <button key={key} onClick={()=>{setStockTab(key);setFilterStockStatut("");setFilterStockFormat("");}} style={{padding:"8px 14px",border:"none",borderBottom:stockTab===key?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:stockTab===key?"#2C3E50":"#9a8870",fontWeight:stockTab===key?500:400,fontSize:"12px",cursor:"pointer",fontFamily:"Georgia,serif"}}>{lbl}</button>
                ))}
              </div>

              {/* Alertes */}
              {(()=>{
                const calcStock = (type) => coiffesStock.filter(c=>c.type===type||(type==="Export"&&c.type==="Export Magnum")).reduce((s,c)=>s+(c.operation==="achat"?parseInt(c.qte)||0:-(parseInt(c.qte)||0)),0);
                const alerteCoiffeCRD = calcStock("CRD") < 500;
                const alerteCoiffeMag = calcStock("CRD Magnum") < 20;
                const alerteCoiffeExp = calcStock("Export") < 500;
                const alerte15 = lots.filter(l=>l.mois>=14&&!l.passage15);
                const hasAlertes = alerteCoiffeCRD || alerteCoiffeExp || alerteCoiffeMag || alerte15.length>0;
                if(!hasAlertes) return null;
                return (
                  <div style={{marginBottom:"16px",display:"grid",gap:"8px"}}>
                    {alerte15.length>0&&(
                      <div style={{padding:"12px 16px",background:"#fff3cd",border:"1px solid #e8c888",borderRadius:"8px",display:"flex",alignItems:"center",gap:"10px"}}>
                        <span style={{fontSize:"18px"}}>!</span>
                        <div style={{flex:1}}>
                          <div style={{fontWeight:500,color:"#c47800",fontSize:"13px"}}>Lots approchant les 15 mois</div>
                          <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginTop:"4px"}}>
                            {alerte15.map(l=>(
                              <span key={l.id} style={{background:"#fff",color:"#c47800",border:"1px solid #e8c888",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>{l.cuvee} {l.millesime} - {l.format} - {l.mois}m</span>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                    {(alerteCoiffeCRD||alerteCoiffeExp||alerteCoiffeMag)&&(
                      <div style={{padding:"12px 16px",background:"#fde8e8",border:"1px solid #f0b4b4",borderRadius:"8px",display:"flex",alignItems:"center",gap:"10px"}}>
                        <span style={{fontSize:"18px"}}>!</span>
                        <div style={{flex:1}}>
                          <div style={{fontWeight:500,color:"#cc2222",fontSize:"13px"}}>Stock coiffes bas</div>
                          <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginTop:"4px"}}>
                            {alerteCoiffeCRD&&<span style={{background:"#fff",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>CRD 75cl : {calcStock("CRD")} coiffes (seuil 500)</span>}
                            {alerteCoiffeExp&&<span style={{background:"#fff",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>Export (75cl + Magnum) : {calcStock("Export")} coiffes (seuil 500)</span>}
                            {calcStock("CRD Magnum")<20&&<span style={{background:"#fff",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>CRD Magnum : {calcStock("CRD Magnum")} coiffes (seuil 20)</span>}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* 2. Filtres */}
              <div style={{display:"flex",gap:"8px",marginBottom:"16px",flexWrap:"wrap",alignItems:"center"}}>
                <input style={{...s.inp,maxWidth:"180px"}} placeholder="Recherche cuvee..." value={filterStockCuvee} onChange={e=>setFilterStockCuvee(e.target.value)}/>
                <select style={{...s.sel,maxWidth:"180px"}} value={filterStockLieu} onChange={e=>setFilterStockLieu(e.target.value)}>
                  <option value="">Tous les lieux</option>
                  {LIEUX_STOCK.map(l=><option key={l} value={l}>{l}</option>)}
                </select>
                {stockTab==="champagne"&&<select style={{...s.sel,maxWidth:"160px"}} value={filterStockFormat} onChange={e=>setFilterStockFormat(e.target.value)}>
                  <option value="">Tous formats</option>
                  <option value="75cl">75cl</option>
                  <option value="Magnum">Magnum</option>
                  <option value="Jeroboam">Jéroboam</option>
                </select>}
                <select style={{...s.sel,maxWidth:"220px"}} value={filterStockStatut} onChange={e=>setFilterStockStatut(e.target.value)}>
                  <option value="">Tous les statuts</option>
                  {[...TOUS_STATUTS_POSSIBLES,"Passage 15 mois (commercialisable)"].map(st=><option key={st} value={st}>{st}</option>)}
                </select>
                <select style={{...s.sel,maxWidth:"160px"}} value={filterStock15} onChange={e=>setFilterStock15(e.target.value)}>
                  <option value="">Tous ages</option>
                  <option value="moins15">Moins de 15 mois</option>
                  <option value="plus15">Plus de 15 mois</option>
                </select>
                <select style={{...s.sel,maxWidth:"150px",...(filterStockBio?{borderColor:"#2d6a00",color:"#2d6a00"}:{})}} value={filterStockBio} onChange={e=>setFilterStockBio(e.target.value)}>
                  <option value="">BIO et non BIO</option>
                  <option value="bio">BIO uniquement</option>
                  <option value="nonbio">Non BIO uniquement</option>
                </select>
                {(filterStockLieu||filterStockStatut||filterStock15||filterStockCuvee||filterStockBio)&&(
                  <button style={s.ghostSm} onClick={()=>{setFilterStockLieu("");setFilterStockStatut("");setFilterStock15("");setFilterStockCuvee("");setFilterStockBio("");}}>Reinitialiser</button>
                )}
                <span style={{marginLeft:"auto",fontSize:"11px",color:"#9a8870"}}>{lotsFusionnes.length} ligne(s) ({lotsFiltre.length} lots) · <b style={{color:"#2C3E50"}}>{lotsFiltre.reduce((x,l)=>x+(parseInt(l.qteActuelle)||0),0).toLocaleString("fr-FR")} btl</b></span>
              </div>

              {/* 3. Tableau */}
              {lotsFiltre.length===0&&(
                <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                  <div style={{fontSize:"32px",marginBottom:"12px"}}>Aucun lot en stock</div>
                  <div style={{fontSize:"13px"}}>Creez un tirage pour alimenter automatiquement le stock.</div>
                </div>
              )}
              {lotsFiltre.length>0&&(
                <div style={{...s.card,padding:0,marginBottom:"24px"}}>
                  <div style={{maxHeight:"65vh",overflowY:"auto",overflowX:"auto",borderRadius:"8px"}}>
                  <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                    <thead>
                      <tr style={{background:"#F0EDE8",borderBottom:"1px solid #d4c4a0"}}>
                        {["Cuvee","Millesime","N° Lot","Format","Date tirage","Age","Statut","Lieu","Qte actuelle","Actions"].map(h=>(
                          <th key={h} style={{textAlign:"left",padding:"10px 12px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500,position:"sticky",top:0,background:"#F0EDE8",zIndex:1,boxShadow:"0 1px 0 #d4c4a0"}}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {lotsFusionnes.map((l,i)=>(
                        <tr key={l.id} style={{borderBottom:"1px solid #ede5d4",background:l.mois>=14&&!l.passage15?"#fff8e8":i%2===0?"#ffffff":"#fffbf5"}}>
                          <td style={{padding:"10px 12px",fontWeight:500,color:"#1a1205"}}>{l.cuvee}{l.isBio&&<span style={{marginLeft:"6px",fontSize:"10px",background:"#2d6a00",color:"#fff",borderRadius:"3px",padding:"1px 5px",fontWeight:600}}>🌿</span>}</td>
                          <td style={{padding:"10px 12px",color:"#6a5838",fontFamily:"monospace"}}>{l.millesime||"-"}</td>
                          <td style={{padding:"10px 12px",color:"#9a8870",fontFamily:"monospace",fontSize:"11px"}}>{l.lot||"-"}</td>
                          <td style={{padding:"10px 12px",color:"#6a5838"}}>{l.format}</td>
                          <td style={{padding:"10px 12px",color:"#9a8870"}}>{fmt(l.dateTirage)}</td>
                          <td style={{padding:"10px 12px"}}>
                            <span style={{background:l.passage15?"#d4f0dd":l.mois>=14?"#fff3cd":"#fde8e8",color:l.passage15?"#1a7a40":l.mois>=14?"#c47800":"#cc2222",borderRadius:"12px",padding:"2px 8px",fontSize:"11px",fontWeight:500}}>{l.mois}m</span>
                            {l.mois>=14&&!l.passage15&&<span style={{marginLeft:"4px",fontSize:"10px",color:"#c47800",fontWeight:"bold"}}>!</span>}
                          </td>
                          <td style={{padding:"10px 12px"}}>
                            <span style={{background:(STATUT_COLORS[l.statut]||{bg:"#e8f0e8"}).bg,color:(STATUT_COLORS[l.statut]||{color:"#2d6a00"}).color,borderRadius:"4px",padding:"2px 8px",fontSize:"10px"}}>{l.statut}</span>
                          </td>
                          <td style={{padding:"10px 12px"}}><span style={{background:(LIEU_COLORS[l.lieu]||{bg:"#ede5d4"}).bg,color:(LIEU_COLORS[l.lieu]||{color:"#6a5838"}).color,borderRadius:"4px",padding:"2px 8px",fontSize:"10px"}}>{l.lieu}</span></td>
                          <td style={{padding:"10px 12px",fontWeight:600,color:"#8B7355",fontFamily:"monospace",fontSize:"14px"}}>{l.qteActuelle}</td>
                          <td style={{padding:"10px 12px"}}>
                            <div style={{display:"flex",gap:"4px"}}>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#185FA5",borderColor:"#b4d0f0"}}
                                onClick={()=>setLotAction({lot:l,action:"mouvement"})}>Mouvement</button>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#1a7a40",borderColor:"#b4d0b4"}}
                                onClick={()=>{setSortieForm({lotId:l._ids?l._ids[0]:l.id,_ids:l._ids||[l.id],qteMax:parseInt(l.qteActuelle)||0,cuvee:l.cuvee,millesime:l.millesime,format:l.format,date:new Date().toISOString().slice(0,10),qte:"",notes:""});setShowSortieForm(true);}}>Sortie</button>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#8B5A2B",borderColor:"#d4b48c"}}
                                onClick={()=>openEditLot(l)}>Modifier</button>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#2C3E50",borderColor:"#d4c4a0"}}
                                onClick={()=>{setDivPreview(null);setLotAction({lot:l,action:"diviser"});}}>Diviser</button>
                              {l.linkedLotId&&(!l._ids||l._ids.length===1)&&stockBouteilles.find(x=>x.id===l.linkedLotId)&&(
                                <button style={{...s.ghostSm,fontSize:"10px",color:"#c47800",borderColor:"#e8c888"}}
                                  onClick={()=>annulerDivision(l)}>Annuler la division</button>
                              )}
                              {l.mois>=14&&!l.passage15&&(
                                <button style={{...s.ghostSm,fontSize:"10px",color:"#1a7a40",borderColor:"#b4d4b4",fontWeight:500}}
                                  onClick={()=>{if(window.confirm("Confirmer le passage en +15 mois pour ce lot ?")){const upd={...l,passage15:true};setStockBouteilles(prev=>prev.map(x=>x.id===l.id?upd:x));fbSave("stockBouteilles",l.id,upd);}}}> Confirmer +15m</button>
                              )}
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                onClick={()=>{if((l.qteActuelle||0)>0)return alert("Impossible de supprimer un lot avec du stock restant ("+l.qteActuelle+" btl). Faites une sortie pour vider le stock.");if(window.confirm("Supprimer ce lot ?")){setStockBouteilles(prev=>prev.filter(x=>x.id!==l.id));fbDelete("stockBouteilles",l.id);}}}>Sup.</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                </div>
              )}

              {/* Totaux (respecte les filtres actifs) - tableau croise quand 2 criteres sont selectionnes */}
              {lotsFiltre.length>0 && (()=>{
                const totalGeneral = lotsFiltre.reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const dims = groupByStock;
                const DIM_LABELS = {cuvee:"Cuvée",lieu:"Lieu",age:"Âge"};
                const dimVal = (dim,l) => dim==="cuvee" ? l.cuvee+(l.millesime?" "+l.millesime:"") : dim==="lieu" ? (l.lieu||"-") : (l.mois>=15 ? "≥ 15 mois" : "< 15 mois");
                const sortVals = (dim,vals) => {
                  if(dim==="age") return ["< 15 mois","≥ 15 mois"].filter(v=>vals.includes(v));
                  if(dim==="lieu") return [...LIEUX_STOCK.filter(v=>vals.includes(v)), ...vals.filter(v=>!LIEUX_STOCK.includes(v))];
                  return [...vals].sort((a,b)=>a.localeCompare(b));
                };
                const barColor = "#c9a876";

                let content;
                if(dims.length===0) {
                  content = <div style={{fontSize:"11px",color:"#9a8870",marginBottom:"4px"}}>Sélectionne un ou plusieurs critères ci-dessus pour voir le détail (ex. Lieu + Âge pour un tableau croisé).</div>;
                } else if(dims.length===1) {
                  // Liste simple avec barre de proportion
                  const dim = dims[0];
                  const grouped = {};
                  lotsFiltre.forEach(l=>{
                    const key = dimVal(dim,l);
                    grouped[key] = (grouped[key]||0) + (parseInt(l.qteActuelle)||0);
                  });
                  const keysTriees = sortVals(dim, Object.keys(grouped));
                  content = (
                    <div style={{display:"grid",gap:"6px",maxHeight:"340px",overflowY:"auto"}}>
                      {keysTriees.map(k=>{
                        const qte = grouped[k];
                        const pct = totalGeneral>0 ? Math.round(qte/totalGeneral*100) : 0;
                        return (
                          <div key={k}>
                            <div style={{display:"flex",justifyContent:"space-between",fontSize:"12px",marginBottom:"2px"}}>
                              <span style={{color:"#6a5838"}}>{k}</span>
                              <span style={{fontWeight:600,color:"#8B7355",fontFamily:"monospace"}}>{qte.toLocaleString("fr-FR")} btl <span style={{color:"#c4b494",fontWeight:400}}>({pct}%)</span></span>
                            </div>
                            <div style={{height:"6px",background:"#ede5d4",borderRadius:"3px",overflow:"hidden"}}>
                              <div style={{height:"100%",width:pct+"%",background:barColor,borderRadius:"3px"}}/>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                } else {
                  // Tableau croise sur les 2 premiers criteres selectionnes (lignes x colonnes)
                  const [rowDim, colDim] = dims;
                  const matrix = {};
                  const rowSet = new Set(), colSet = new Set();
                  lotsFiltre.forEach(l=>{
                    const rk = dimVal(rowDim,l), ck = dimVal(colDim,l);
                    rowSet.add(rk); colSet.add(ck);
                    matrix[rk] = matrix[rk]||{};
                    matrix[rk][ck] = (matrix[rk][ck]||0) + (parseInt(l.qteActuelle)||0);
                  });
                  const rows = sortVals(rowDim, [...rowSet]);
                  const cols = sortVals(colDim, [...colSet]);
                  const rowTotal = (rk) => cols.reduce((s,ck)=>s+((matrix[rk]||{})[ck]||0),0);
                  const colTotal = (ck) => rows.reduce((s,rk)=>s+((matrix[rk]||{})[ck]||0),0);
                  content = (
                    <div style={{overflowX:"auto"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead>
                          <tr style={{borderBottom:"1.5px solid #d4c4a0"}}>
                            <th style={{textAlign:"left",padding:"6px 10px",color:"#7a6840",fontWeight:600}}>{DIM_LABELS[rowDim]} \ {DIM_LABELS[colDim]}</th>
                            {cols.map(ck=><th key={ck} style={{textAlign:"right",padding:"6px 10px",color:"#7a6840",fontWeight:600}}>{ck}</th>)}
                            <th style={{textAlign:"right",padding:"6px 10px",color:"#2C3E50",fontWeight:700}}>Total</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((rk,i)=>(
                            <tr key={rk} style={{borderBottom:"0.5px solid #ede5d4",background:i%2===0?"#fffbf5":"#ffffff"}}>
                              <td style={{padding:"6px 10px",color:"#6a5838",fontWeight:500}}>{rk}</td>
                              {cols.map(ck=>{
                                const v = (matrix[rk]||{})[ck]||0;
                                return <td key={ck} style={{textAlign:"right",padding:"6px 10px",color:v>0?"#8B7355":"#d4c4a0",fontFamily:"monospace"}}>{v>0?v.toLocaleString("fr-FR"):"-"}</td>;
                              })}
                              <td style={{textAlign:"right",padding:"6px 10px",fontWeight:600,color:"#2C3E50",fontFamily:"monospace"}}>{rowTotal(rk).toLocaleString("fr-FR")}</td>
                            </tr>
                          ))}
                          <tr style={{borderTop:"1.5px solid #d4c4a0"}}>
                            <td style={{padding:"6px 10px",fontWeight:700,color:"#2C3E50"}}>Total</td>
                            {cols.map(ck=><td key={ck} style={{textAlign:"right",padding:"6px 10px",fontWeight:600,color:"#2C3E50",fontFamily:"monospace"}}>{colTotal(ck).toLocaleString("fr-FR")}</td>)}
                            <td style={{textAlign:"right",padding:"6px 10px",fontWeight:700,color:"#2C3E50",fontFamily:"monospace"}}>{totalGeneral.toLocaleString("fr-FR")}</td>
                          </tr>
                        </tbody>
                      </table>
                      {dims.length>2 && <div style={{fontSize:"10px",color:"#9a8870",marginTop:"6px"}}>Le 3e critère ({DIM_LABELS[dims[2]]}) n'est pas affiché dans ce tableau croisé (limité à 2 axes) — désélectionne-le ou remplace-le pour changer les axes.</div>}
                    </div>
                  );
                }

                return (
                  <div style={{...s.card,padding:"16px 20px",marginTop:"16px"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:showTotauxDetail?"12px":"0",flexWrap:"wrap",gap:"8px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Totaux ({lotsFiltre.length} lot{lotsFiltre.length>1?"s":""} — filtres appliqués)</div>
                      <button style={{...s.ghostSm,fontSize:"11px"}} onClick={()=>setShowTotauxDetail(v=>!v)}>{showTotauxDetail?"Masquer le détail":"Voir le détail"}</button>
                    </div>
                    {showTotauxDetail && (
                      <>
                        <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginBottom:"12px"}}>
                          {[["cuvee","Cuvée"],["lieu","Lieu"],["age","Âge"]].map(([val,lbl])=>(
                            <button key={val} onClick={()=>setGroupByStock(prev=>prev.includes(val)?prev.filter(x=>x!==val):[...prev,val])}
                              style={{padding:"4px 10px",borderRadius:"5px",border:`0.5px solid ${groupByStock.includes(val)?"#8B7355":"#d4c4a0"}`,background:groupByStock.includes(val)?"#F0EDE8":"transparent",color:groupByStock.includes(val)?"#8B7355":"#9a8870",fontSize:"11px",cursor:"pointer",fontWeight:groupByStock.includes(val)?600:400}}>
                              {groupByStock.includes(val)?"✓ ":""}{lbl}
                            </button>
                          ))}
                        </div>
                        {content}
                      </>
                    )}
                    <div style={{display:"flex",justifyContent:"space-between",padding:"8px 10px",marginTop:showTotauxDetail?"10px":"0",borderTop:showTotauxDetail?"1px solid #d4c4a0":"none",fontSize:"13px"}}>
                      <span style={{fontWeight:500,color:"#2C3E50"}}>Total général</span>
                      <span style={{fontWeight:700,color:"#2C3E50",fontFamily:"monospace"}}>{totalGeneral.toLocaleString("fr-FR")} btl</span>
                    </div>
                  </div>
                );
              })()}

              {/* Encart coiffes */}
              {(()=>{
                const calcStock = (type) => coiffesStock.filter(c=>c.type===type||(type==="Export"&&c.type==="Export Magnum")).reduce((s,c)=>s+(c.operation==="achat"?parseInt(c.qte)||0:-(parseInt(c.qte)||0)),0);
                const stockCRD = calcStock("CRD");
                const stockCRDMag = calcStock("CRD Magnum");
                const stockCRDJer = calcStock("CRD Jeroboam");
                const stockExport = calcStock("Export");
                const stockExpJer = calcStock("Export Jeroboam");
                const stockVignetteCRD = calcStock("Vignette CRD Coteaux");
                const stockNeutre50 = calcStock("Neutre 50cl");
                const stockNeutre3L = calcStock("Neutre 3L");
                return (
                  <div style={{...s.card,padding:"16px 20px",marginTop:"16px",marginBottom:"16px"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Stock coiffes</div>
                      <button style={s.btnSm} onClick={()=>setShowCoiffesForm(true)}>+ Achat coiffes</button>
                    </div>
                    <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:"8px"}}>
                      {[["CRD 75cl",stockCRD,"#6a2d8a"],["CRD Mag",stockCRDMag,"#6a2d8a"],["CRD Jer",stockCRDJer,"#6a2d8a"],
                        ["Export 75cl/Mag",stockExport,"#8a2d6a"],["Export Jer",stockExpJer,"#8a2d6a"],
                        ["Vignette CRD Coteaux",stockVignetteCRD,"#2d6a5c"],
                        ["Neutre 50cl (Ratafia)",stockNeutre50,"#5c2a08"],["Neutre 3L (Ratafia)",stockNeutre3L,"#5c2a08"]
                      ].filter(([,q])=>q>0||true).map(([lbl,q,col])=>(
                        <div key={lbl} style={{padding:"8px",background:q<50?"#fde8e8":"#f0fff4",borderRadius:"6px",textAlign:"center"}}>
                          <div style={{fontSize:"10px",color:col,fontWeight:500,marginBottom:"2px"}}>{lbl}</div>
                          <div style={{fontSize:"18px",fontWeight:600,color:q<50?"#cc2222":"#1a7a40"}}>{q}</div>
                        </div>
                      ))}
                    </div>
                    {coiffesStock.length>0&&(
                      <div style={{marginTop:"12px",borderTop:"0.5px solid #ede5d4",paddingTop:"10px"}}>
                        <div style={{fontSize:"11px",color:"#9a8870",marginBottom:"6px",cursor:"pointer",display:"flex",justifyContent:"space-between"}} onClick={()=>setShowHistCoiffes(p=>!p)}>Dernieres operations {showHistCoiffes?"▲":"▼"}</div>
                        {showHistCoiffes&&[...coiffesStock].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,5).map(c=>(
                          <div key={c.id} style={{display:"flex",justifyContent:"space-between",fontSize:"11px",padding:"3px 0",borderBottom:"0.5px solid #f5f0e8"}}>
                            <span style={{color:"#9a8870"}}>{fmt(c.date)}</span>
                            <span style={{color:c.type==="CRD"?"#6a2d8a":"#8a2d6a",fontWeight:500}}>{c.type}</span>
                            <span style={{color:c.operation==="achat"?"#1a7a40":"#cc2222"}}>{c.operation==="achat"?"+":"-"}{c.qte}</span>
                            <button style={{...s.ghostSm,fontSize:"9px",color:"#cc2222",borderColor:"#f0b4b4",padding:"1px 4px"}} onClick={()=>{if(window.confirm("Supprimer ?")){setCoiffesStock(prev=>prev.filter(x=>x.id!==c.id));fbDelete("coiffes",c.id);}}}>x</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Historique sorties */}
              {clotures.filter(c=>c.type==="sortie").length>0&&(
                <div style={{...s.card,padding:"16px 20px",marginTop:"16px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px",cursor:"pointer"}} onClick={()=>setShowHistSorties(p=>!p)}>
                    <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Historique des sorties {showHistSorties?"▲":"▼"}</div>
                    <div style={{display:"flex",gap:"6px"}}>
                      {[...new Set(clotures.filter(c=>c.type==="sortie").map(c=>c.date.slice(0,7)))].sort().map(mois=>(
                        <button key={mois} style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                          onClick={()=>{if(window.confirm("Archiver et supprimer toutes les sorties de "+mois+" ?")){
                            const toDelete = clotures.filter(c=>c.type==="sortie"&&c.date.slice(0,7)===mois);
                            toDelete.forEach(c=>fbDelete("clotures",c.id));
                            setClotures(prev=>prev.filter(c=>!(c.type==="sortie"&&c.date.slice(0,7)===mois)));
                          }}}>Archiver {mois}</button>
                      ))}
                    </div>
                  </div>
                  {(()=>{
                    const sorties = clotures.filter(c=>c.type==="sortie");
                    const tots = {};
                    sorties.forEach(c=>{
                      const k = (c.statut||"Vente")+"|"+(c.format||"75cl");
                      tots[k] = (tots[k]||0) + (parseInt(c.qte)||0);
                    });
                    const totCRD75 = sorties.filter(c=>c.statut==="Habille CRD"&&c.format==="75cl").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totCRDMag = sorties.filter(c=>c.statut==="Habille CRD"&&c.format==="Magnum").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totCRDJer = sorties.filter(c=>c.statut==="Habille CRD"&&c.format==="Jeroboam").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totExp75 = sorties.filter(c=>c.statut==="Habille Export"&&c.format==="75cl").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totExpMag = sorties.filter(c=>c.statut==="Habille Export"&&c.format==="Magnum").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totExpJer = sorties.filter(c=>c.statut==="Habille Export"&&c.format==="Jeroboam").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    return (
                      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px",marginBottom:"14px",padding:"10px",background:"#F0EDE8",borderRadius:"6px"}}>
                        {totCRD75+totCRDMag+totCRDJer>0&&<div>
                          <div style={{fontSize:"11px",fontWeight:500,color:"#6a2d8a",marginBottom:"4px"}}>CRD</div>
                          {totCRD75>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>75cl : <strong>{totCRD75}</strong> btl</div>}
                          {totCRDMag>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Magnum : <strong>{totCRDMag}</strong></div>}
                          {totCRDJer>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Jeroboam : <strong>{totCRDJer}</strong></div>}
                        </div>}
                        {totExp75+totExpMag+totExpJer>0&&<div>
                          <div style={{fontSize:"11px",fontWeight:500,color:"#8a2d6a",marginBottom:"4px"}}>Export</div>
                          {totExp75>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>75cl : <strong>{totExp75}</strong> btl</div>}
                          {totExpMag>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Magnum : <strong>{totExpMag}</strong></div>}
                          {totExpJer>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Jeroboam : <strong>{totExpJer}</strong></div>}
                        </div>}
                      </div>
                    );
                  })()}
                  {showHistSorties&&clotures.filter(c=>c.type==="sortie").sort((a,b)=>b.date.localeCompare(a.date)).map(c=>(
                    <div key={c.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:"0.5px solid #ede5d4",fontSize:"12px"}}>
                      <div>
                        <span style={{fontWeight:500,color:"#1a1205"}}>{fmt(c.date)}</span>
                        <span style={{color:"#6a5838",marginLeft:"8px"}}>{c.cuvee}</span>
                        <span style={{color:"#8B7355",fontFamily:"monospace",marginLeft:"8px",fontWeight:500}}>{c.qte} {c.format==="Magnum"?"Magnums":c.format==="Jeroboam"?"Jeroboams":"btl"} sorties</span>
                        {c.notes&&<span style={{color:"#9a8870",marginLeft:"8px",fontStyle:"italic"}}>{c.notes}</span>}
                      </div>
                      <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>{ if(!window.confirm("Annuler cette sortie ?")) return; const lot=stockBouteilles.find(x=>x.id===c.lotId); if(lot){const upd={...lot,qteActuelle:(lot.qteActuelle||0)+(parseInt(c.qte)||0)};setStockBouteilles(p=>p.map(x=>x.id===lot.id?upd:x));fbSave("stockBouteilles",lot.id,upd);} setClotures(p=>p.filter(x=>x.id!==c.id));fbDelete("clotures",c.id); }}>Annuler</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* -- TIRAGES -- */}
        {view==="assemblage" && (
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"20px",color:"#2C3E50"}}>Assemblages</div>
              <button style={s.btn} onClick={()=>{setEditingAssemblage(null);setAssemblageForm({nomCuvee:"",date:new Date().toISOString().slice(0,10),isBio:false,sources:[{type:"tonneau",id:"",volume:""}],cuveAssemblageId:"",destTirageId:"",destTirageVol:"",destRetours:[{id:"",volume:""}],destRetoursRI:[{id:"",volume:""}],notes:""});setShowAssemblageForm(true);}}>+ Nouvel assemblage</button>
            </div>
            {assemblages.length===0&&<div style={{...s.card,color:"#9a8870",fontStyle:"italic"}}>Aucun assemblage enregistré.</div>}
            {[...new Set(assemblages.map(a=>a.date?.slice(0,4)))].sort().reverse().map(annee=>(
              <div key={annee} style={{marginBottom:"24px"}}>
                <div style={{fontFamily:"Georgia,serif",fontSize:"16px",color:"#2C3E50",marginBottom:"12px",borderBottom:"1px solid #d4c4a0",paddingBottom:"6px"}}>Campagne {annee}</div>
                {assemblages.filter(a=>a.date?.slice(0,4)===annee).sort((a,b)=>new Date(b.date)-new Date(a.date)).map(a=>(
                  <div key={a.id} style={{...s.card,marginBottom:"12px",borderLeft:"3px solid #2C3E50"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"start",marginBottom:"10px"}}>
                      <div>
                        <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#2C3E50"}}>{a.nomCuvee||"Sans nom"}{a.isBio&&<span style={{marginLeft:"8px",fontSize:"11px",background:"#2d6a00",color:"#fff",borderRadius:"4px",padding:"2px 7px",fontWeight:600}}>🌿 BIO</span>}</div>
                        <div style={{fontSize:"12px",color:"#9a8870"}}>{fmt(a.date)}</div>
                      </div>
                      <div style={{display:"flex",gap:"6px"}}>
                        <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{
                          const destRetours = a.destRetours && a.destRetours.length>0 ? a.destRetours
                            : a.destRetourId ? [{id:a.destRetourId,volume:a.destRetourVol||""}]
                            : [{id:"",volume:""}];
                          const destRetoursRI = a.destRetoursRI && a.destRetoursRI.length>0 ? a.destRetoursRI : [{id:"",volume:""}];
                          setAssemblageForm({...a, destRetours, destRetoursRI, sources: a.sources&&a.sources.length>0?a.sources:[{type:"tonneau",id:"",volume:""}]});
                          setEditingAssemblage(a);
                          setShowAssemblageForm(true);
                        }}>Modifier</button>
                        <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>{
                          if(!window.confirm("Supprimer cet assemblage et restituer les volumes ?")) return;
                          // Restituer volumes aux sources
                          const updFuts = tonneaux.map(t=>{
                            const src = (a.sources||[]).find(s=>s.id===t.id);
                            const vol = parseFloat(src?.volume)||0;
                            if(vol>0) {
                              const updated = {...t, contenuActuel:(t.contenuActuel||0)+vol, statut:"actif"};
                              saveTonneau(updated); return updated;
                            }
                            // Annuler retour reserve ou RI fût
                            const retourFutMatch = (a.destRetours||[]).find(r=>r.id===t.id&&!r.id?.startsWith("cuve_"))
                              || (a.destRetoursRI||[]).find(r=>r.id===t.id&&!r.id?.startsWith("cuve_"));
                            if(retourFutMatch) {
                              const volR = parseFloat(retourFutMatch.volume)||0;
                              const newVol = Math.max(0,(t.contenuActuel||0)-volR);
                              const updated = estVide(newVol) ? viderFut(t) : {...t, contenuActuel:newVol};
                              saveTonneau(updated); return updated;
                            }
                            return t;
                          });
                          setTonneaux(updFuts);
                          // Annuler cuve assemblage (retirer le volume net qui y avait ete ajoute)
                          if(a.cuveAssemblageId) {
                            const volTotalA = (a.sources||[]).reduce((s,src)=>s+(parseFloat(src.volume)||0),0);
                            const volSortieA = (parseFloat(a.destTirageVol)||0)+((a.destRetours||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0))+((a.destRetoursRI||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0));
                            const volNetA = volTotalA - volSortieA;
                            setCuvesCuverie(prev=>prev.map(c=>{
                              if(c.id===a.cuveAssemblageId) {
                                const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(volNetA/100));
                                fbSave("cuvesCuverie",c.id,updated); return updated;
                              }
                              return c;
                            }));
                          }
                          // Annuler cuve tirage
                          if(a.destTirageId) {
                            const volT = parseFloat(a.destTirageVol)||0;
                            setCuvesCuverie(prev=>prev.map(c=>{
                              if(c.id===a.destTirageId) {
                                const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(volT/100));
                                fbSave("cuvesCuverie",c.id,updated); return updated;
                              }
                              return c;
                            }));
                          }
                          // Annuler retour cuve (reserve + RI)
                          [...(a.destRetours||[]),...(a.destRetoursRI||[])].filter(r=>r.id?.startsWith("cuve_")).forEach(r=>{
                            const cuveId = r.id.replace("cuve_","");
                            const volR = parseFloat(r.volume)||0;
                            setCuvesCuverie(prev=>prev.map(c=>{
                              if(c.id===cuveId) {
                                const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(volR/100));
                                fbSave("cuvesCuverie",c.id,updated); return updated;
                              }
                              return c;
                            }));
                          });
                          // Restituer les cuves sources
                          (a.sources||[]).filter(src=>src.type==="cuve"&&src.id).forEach(src=>{
                            const volS = parseFloat(src.volume)||0;
                            if(volS<=0) return;
                            setCuvesCuverie(prev=>prev.map(c=>{
                              if(c.id===src.id) {
                                const updated = {...c, contenuActuelHL:String((parseFloat(c.contenuActuelHL)||0)+(volS/100))};
                                fbSave("cuvesCuverie",c.id,updated); return updated;
                              }
                              return c;
                            }));
                          });
                          setAssemblages(prev=>prev.filter(x=>x.id!==a.id));
                          deleteAssemblageFb(a.id);
                        }}>Supprimer</button>
                      </div>
                    </div>
                    <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px",fontSize:"12px"}}>
                      <div style={{background:"#f4f6f7",borderRadius:"6px",padding:"10px"}}>
                        <div style={{fontWeight:500,color:"#2C3E50",marginBottom:"6px"}}>Sources</div>
                        {(a.sources||[]).map((src,i)=>(
                          <div key={i} style={{display:"flex",justifyContent:"space-between",padding:"3px 0",borderBottom:"0.5px solid #e0e8f0"}}>
                            <span style={{color:"#4A6274"}}>
                              {src.type==="cuve"
                                ? "🥃 Cuve — "+(cuvesCuverie.find(c=>c.id===src.id)?.nom||src.id)
                                : (src.type==="reserve"?"🍷 Réserve ":src.type==="ri"?"🔒 RI ":"🛢 Fût ")+src.id+((()=>{ const v = src.vinDenomination || vinDuFutAuJour(src.id, a.date); return v ? " — "+v : ""; })())
                              }
                            </span>
                            <span style={{fontWeight:500}}>{src.volume} L</span>
                          </div>
                        ))}
                        <div style={{display:"flex",justifyContent:"space-between",padding:"4px 0",fontWeight:600,color:"#2C3E50",borderTop:"1px solid #d4c4a0",marginTop:"4px"}}>
                          <span>Total assemblé</span>
                          <span>{(a.sources||[]).reduce((s,src)=>s+(parseFloat(src.volume)||0),0).toLocaleString()} L</span>
                        </div>
                      </div>
                      <div style={{background:"#f4f6f7",borderRadius:"6px",padding:"10px"}}>
                        <div style={{fontWeight:500,color:"#2C3E50",marginBottom:"6px"}}>Destinations</div>
                        {a.cuveAssemblageId&&<div style={{display:"flex",justifyContent:"space-between",padding:"3px 0",borderBottom:"0.5px solid #e0e8f0"}}>
                          <span style={{color:"#8B6000"}}>🥃 Cuve d'assemblage — {cuvesCuverie.find(c=>c.id===a.cuveAssemblageId)?.nom||a.cuveAssemblageId}</span>
                          <span style={{fontWeight:500}}>{((a.sources||[]).reduce((s,src)=>s+(parseFloat(src.volume)||0),0)-(parseFloat(a.destTirageVol)||0)-((a.destRetours||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0))-((a.destRetoursRI||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0))).toLocaleString()} L</span>
                        </div>}
                        {a.destTirageId&&<div style={{display:"flex",justifyContent:"space-between",padding:"3px 0",borderBottom:"0.5px solid #e0e8f0"}}>
                          <span style={{color:"#2d6a00"}}>🍾 Tirage — {cuvesCuverie.find(c=>c.id===a.destTirageId)?.nom||a.destTirageId}</span>
                          <span style={{fontWeight:500}}>{a.destTirageVol} L</span>
                        </div>}
                        {(a.destRetours||[]).filter(r=>r.id&&r.volume).map((r,i)=>(
                          <div key={i} style={{display:"flex",justifyContent:"space-between",padding:"3px 0",borderBottom:"0.5px solid #e0e8f0"}}>
                            <span style={{color:"#7a5200"}}>🔄 Retour réserve — {r.id.startsWith("cuve_")?(cuvesCuverie.find(c=>c.id===r.id.replace("cuve_",""))?.nom||r.id):(r.id+(tonneaux.find(t=>t.id===r.id)?.denomination?" — "+tonneaux.find(t=>t.id===r.id).denomination:""))}</span>
                            <span style={{fontWeight:500}}>{r.volume} L</span>
                          </div>
                        ))}
                        {(a.destRetoursRI||[]).filter(r=>r.id&&r.volume).map((r,i)=>(
                          <div key={i} style={{display:"flex",justifyContent:"space-between",padding:"3px 0",borderBottom:"0.5px solid #e0e8f0"}}>
                            <span style={{color:"#6a3a8a"}}>🔒 Retour RI — {r.id.startsWith("cuve_")?(cuvesCuverie.find(c=>c.id===r.id.replace("cuve_",""))?.nom||r.id):(r.id+(tonneaux.find(t=>t.id===r.id)?.denomination?" — "+tonneaux.find(t=>t.id===r.id).denomination:""))}</span>
                            <span style={{fontWeight:500}}>{r.volume} L</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    {a.notes&&<div style={{marginTop:"8px",fontSize:"12px",color:"#6a5838",fontStyle:"italic",borderTop:"0.5px solid #ede5d4",paddingTop:"8px"}}>{a.notes}</div>}
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}

        {view==="tirages" && (()=>{
          const anneesTirages = [...new Set(tirages.map(t=>t.date?.slice(0,4)).filter(Boolean))].sort().reverse();
          const tiragesAffiches = [...tirages].filter(t=>!filterTirageAnnee||t.date?.slice(0,4)===filterTirageAnnee).sort((a,b)=>new Date(b.date)-new Date(a.date));
          return (
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px",flexWrap:"wrap",gap:"10px"}}>
              <div style={{fontSize:"13px",color:"#7a6840"}}>{tiragesAffiches.length} tirage(s){filterTirageAnnee?" en "+filterTirageAnnee:""} ({tirages.length} au total)</div>
              <div style={{display:"flex",gap:"8px",alignItems:"center"}}>
                <select style={{...s.sel,maxWidth:"140px"}} value={filterTirageAnnee} onChange={e=>setFilterTirageAnnee(e.target.value)}>
                  <option value="">Toutes les années</option>
                  {anneesTirages.map(a=><option key={a} value={a}>{a}</option>)}
                </select>
                <button style={s.btn} onClick={()=>{setTirageForm(TIRAGE_EMPTY);setEditingTirage(null);setShowTirageForm(true);}}>
                  + Nouveau tirage
                </button>
              </div>
            </div>

            {tirages.length===0 && (
              <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                <div style={{fontSize:"32px",marginBottom:"12px"}}>Aucun tirage enregistré</div>
                <div style={{fontSize:"13px",marginBottom:"16px"}}>Créez votre premier tirage pour commencer le suivi.</div>
                <button style={s.btn} onClick={()=>{setTirageForm(TIRAGE_EMPTY);setEditingTirage(null);setShowTirageForm(true);}}>+ Nouveau tirage</button>
              </div>
            )}
            {tirages.length>0 && tiragesAffiches.length===0 && (
              <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                <div style={{fontSize:"14px"}}>Aucun tirage en {filterTirageAnnee}.</div>
              </div>
            )}

            <div style={{display:"grid",gap:"14px"}}>
              {tiragesAffiches.map(t=>(
                <div key={t.id} style={{...s.card,borderLeft:"3px solid #533AB7"}}>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:"16px"}}>
                    {/* Identite */}
                    <div>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#2C3E50",marginBottom:"2px"}}>{t.cuvee}{t.isBio&&<span style={{marginLeft:"8px",fontSize:"11px",background:"#2d6a00",color:"#fff",borderRadius:"4px",padding:"2px 7px",fontWeight:600}}>🌿 BIO</span>}</div>
                      <div style={{fontSize:"12px",color:"#9a8870",marginBottom:"8px"}}>{fmt(t.date)} - {t.operateur}</div>
                      {t.millesime&&<div style={{fontSize:"11px",color:"#6a5838"}}>Millésime : <strong>{t.millesime}</strong></div>}
                      {t.futsSources?.length>0&&(
                        <div style={{fontSize:"11px",color:"#6a5838",marginTop:"3px"}}>
                          Futs : {t.futsSources.join(", ")}
                        </div>
                      )}
                      {t.cuveSourceId&&(
                        <div style={{fontSize:"11px",color:"#6a5838",marginTop:"3px"}}>
                          Cuve source : {cuvesCuverie.find(c=>c.id===t.cuveSourceId)?.nom||t.cuveSourceId}
                        </div>
                      )}
                    </div>

                    {/* Volumes assembles */}
                    <div style={{borderLeft:"0.5px solid #d4c4a0",paddingLeft:"14px"}}>
                      <div style={s.lbl}>Volume assemblé</div>
                      <div style={{fontSize:"20px",fontWeight:500,color:"#533AB7"}}>{t.volAssemble?.toFixed(1)} L</div>
                      <div style={{fontSize:"11px",color:"#9a8870",marginTop:"4px"}}>
                        Vin : {t.volumeTotal||0} L
                      </div>
                      {t.volLevain>0&&(
                        <div style={{fontSize:"11px",color:"#9a8870"}}>
                          Levain : {t.volLevain?.toFixed(1)} L
                        </div>
                      )}
                    </div>

                    {/* Produits oenologiques ajoutés (anciens tirages : levain) */}
                    <div style={{borderLeft:"0.5px solid #d4c4a0",paddingLeft:"14px"}}>
                      <div style={s.lbl}>Produits œnologiques</div>
                      {(t.produitsOeno||[]).length>0 ? (
                        <div style={{display:"grid",gap:"4px"}}>
                          {t.produitsOeno.map((p,i)=>(
                            <div key={i}>
                              <div style={{fontSize:"12px",fontWeight:500,color:"#1a1205"}}>{p.nom}{p.quantite?<span style={{fontWeight:400,color:"#6a5838"}}> · {p.quantite} {p.unite}</span>:null}</div>
                              {p.lot&&<div style={{display:"inline-flex",background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"0 6px",fontSize:"10px",color:"#2C3E50",fontFamily:"monospace"}}>Lot: {p.lot}</div>}
                            </div>
                          ))}
                        </div>
                      ) : t.levainLevureNom ? (
                        <div>
                          <div style={{fontSize:"13px",fontWeight:500,color:"#1a1205",marginBottom:"3px"}}>{t.levainLevureNom} <span style={{fontSize:"10px",color:"#9a8870",fontWeight:400}}>(levain)</span></div>
                          {t.levainLot&&<div style={{display:"inline-flex",alignItems:"center",background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"1px 7px",fontSize:"10px",color:"#2C3E50",fontFamily:"monospace",marginBottom:"4px"}}>Lot: {t.levainLot}</div>}
                          <div style={{fontSize:"11px",color:"#9a8870"}}>
                            Eau: {t.levainEau||0}L · Vin: {t.levainVin||0}L · Lev: {t.levainLevure||0}L
                          </div>
                        </div>
                      ) : <div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucun produit</div>}
                    </div>

                    {/* Bouteilles */}
                    <div style={{borderLeft:"0.5px solid #d4c4a0",paddingLeft:"14px"}}>
                      <div style={s.lbl}>Mise en bouteilles</div>
                      <div style={{fontSize:"20px",fontWeight:500,color:"#1a7a40"}}>{t.volBouteilles?.toFixed(1)} L</div>
                      <div style={{marginTop:"6px",display:"flex",flexDirection:"column",gap:"3px"}}>
                        {(parseFloat(t.qte75)||0)>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>
                          <span style={{display:"inline-block",width:"18px",height:"18px",background:"#d4edc0",borderRadius:"3px",textAlign:"center",lineHeight:"18px",fontSize:"10px",marginRight:"5px",color:"#2d6a00",fontFamily:"monospace"}}>{t.typeProduit==="ratafia"?50:75}</span>
                          {t.qte75} bouteilles = {((parseFloat(t.qte75)||0)*(t.typeProduit==="ratafia"?0.5:0.75)).toFixed(0)}L
                        </div>}
                        {(parseFloat(t.qteMagnum)||0)>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>
                          <span style={{display:"inline-block",width:"18px",height:"18px",background:"#E8E0D0",borderRadius:"3px",textAlign:"center",lineHeight:"18px",fontSize:"10px",marginRight:"5px",color:"#2C3E50",fontFamily:"monospace"}}>M</span>
                          {t.qteMagnum} magnums = {((parseFloat(t.qteMagnum)||0)*1.5).toFixed(0)}L
                        </div>}
                        {(parseFloat(t.qteJeroboam)||0)>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>
                          <span style={{display:"inline-block",width:"18px",height:"18px",background:"#fdd0d0",borderRadius:"3px",textAlign:"center",lineHeight:"18px",fontSize:"10px",marginRight:"5px",color:"#8B0000",fontFamily:"monospace"}}>J</span>
                          {t.qteJeroboam} jeroboams = {((parseFloat(t.qteJeroboam)||0)*3.0).toFixed(0)}L
                        </div>}
                      </div>
                    </div>
                  </div>
                  {(t.cuveDestId||t.nouvelleCuveId)&&(
                    <div style={{marginTop:"10px",paddingTop:"10px",borderTop:"0.5px solid #ede5d4",display:"flex",alignItems:"center",gap:"8px",fontSize:"12px"}}>
                      <span style={{color:"#9a8870"}}>Stocke dans :</span>
                      <span style={{background:"#eeedfe",color:"#533AB7",border:"0.5px solid #534ab744",borderRadius:"4px",padding:"2px 10px",fontFamily:"monospace",fontWeight:500}}>
                        {t.cuveDestId || t.nouvelleCuveId}
                      </span>
                      <span style={{color:"#9a8870",fontSize:"11px"}}>{t.volAssemble?.toFixed(1)} L</span>
                    </div>
                  )}
                  {t.notes&&<div style={{marginTop:"12px",paddingTop:"10px",borderTop:"0.5px solid #ede5d4",fontSize:"12px",color:"#6a5838",fontStyle:"italic"}}>{t.notes}</div>}
                  <div style={{marginTop:"10px",display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #ede5d4",paddingTop:"10px"}}>
                    <button style={{background:"#F0EDE8",color:"#2C3E50",border:"0.5px solid #d4c4a0",borderRadius:"4px",padding:"4px 12px",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}
                      onClick={()=>openEditTirage(t)}>
                      Modifier
                    </button>
                    <button style={{background:"#fce8e8",color:"#cc2222",border:"0.5px solid #f0b4b4",borderRadius:"4px",padding:"4px 12px",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}
                      onClick={()=>{
  if(!window.confirm("Supprimer ce tirage et restituer les volumes ?")) return;
  // Restituer volumes aux futs sources (ancien systeme)
  const updFuts = tonneaux.map(fut=>{
    const vol = parseFloat(t.futsSourcesVolumes?.[fut.id])||0;
    if(vol>0) {
      const newVol = (fut.contenuActuel||0)+vol;
      const updated = {...fut, contenuActuel:newVol, statut:"actif"};
      saveTonneau(updated); return updated;
    }
    return fut;
  });
  setTonneaux(updFuts);
  // Restituer volume a la cuve source (cuverie)
  if(t.cuveSourceId) {
    const volHL = (parseFloat(t.volumeTotal)||0)/100;
    setCuvesCuverie(prev=>prev.map(c=>{
      if(c.id===t.cuveSourceId) {
        const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+volHL)*100)/100)};
        fbSave("cuvesCuverie",c.id,updated); return updated;
      }
      return c;
    }));
  }
  setTirages(prev=>prev.filter(tr=>tr.id!==t.id));
  deleteTirageFb(t.id);
}}>
                      Supprimer
                    </button>
                  </div>
                </div>
              ))}
            </div>
            {renderFacturesOeno("tirages", filterTirageAnnee)}
          </div>
          );
        })()}

        {/* -- DÉGUSTATIONS (vue globale) -- */}
        {(view==="justificatifs" || view.startsWith("justif_")) && (()=>{
          const sousPage = view==="justificatifs" ? "justif_vigne" : view;
          const domPage = {justif_vigne:"vigne", justif_vinif:"vinif", justif_stock:"stock", justif_officiel:"officiel", justif_labo:"labo", justif_autre:"autre"}[sousPage] || "";
          const auj = new Date().toISOString().slice(0,10);
          const nrm = (x) => String(x||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/\s+/g," ").trim();
          const q = nrm(justRecherche);
          const passeRecherche = (p) => (!justCamp || p._camp===justCamp)
            && (!q || nrm(`${p.nom} ${p.fournisseur||""} ${p.produits||""} ${p._catLbl} ${JUSTIF_TYPES[p._type]?.lbl||""}`).includes(q));
          const liste = justifs.filter(p=>(!domPage || p._dom===domPage) && (!justCat || p._cat===justCat) && (sousPage!=="justif_fournisseurs" || !justFourn || nrm(p.fournisseur)===nrm(justFourn)) && passeRecherche(p))
            .sort((a,b)=>(b._date||"").localeCompare(a._date||"") || String(a.nom||"").localeCompare(String(b.nom||"")));
          const campsDispo = [...new Set([String(new Date().getFullYear()), ...justifs.map(p=>p._camp).filter(Boolean)])].sort().reverse();
          const fournDispo = [...new Set([...justifs.map(p=>(p.fournisseur||"").trim()), ...stockProduits.map(sp=>(sp.fournisseur||"").trim())].filter(Boolean))].sort((a,b)=>a.localeCompare(b,"fr"));
          const th = (h,k) => <th key={k||h} style={{textAlign:"left",padding:"7px 9px",fontSize:"10px",letterSpacing:"0.05em",textTransform:"uppercase",color:"#8a7248",fontWeight:600,whiteSpace:"nowrap"}}>{h}</th>;
          // ---- À vérifier (audit bio) ----
          const Y = justVerifCamp || String(new Date().getFullYear());
          const certifsDe = (f) => justifs.filter(p=>p._type==="certificat_bio" && nrm(p.fournisseur)===nrm(f)).sort((a,b)=>String(b.dateValidite||"").localeCompare(String(a.dateValidite||"")));
          const etatFourn = (f) => { const cs = certifsDe(f); if(!cs.length) return {k:"aucun", txt:"Aucun certificat bio", c:"#b03a2e", bg:"#fbe9e7"};
            const e = etatCertifJustif(cs[0]); return e || {k:"ok", txt:"Certificat sans date de validité", c:"#7a6840", bg:"#f0ede8"}; };
          const prodsUtilises = produitsUtilisesCampagne(Y);
          const lignesVerif = prodsUtilises.map(pr=>{
            const docs = justifs.filter(p=>pr.cle.length>=3 && nrm(`${p.produits||""} ${p.nom||""}`).includes(pr.cle));
            const sp = stockProduits.find(x=>nrm(x.nom)===pr.cle);
            const fourn = (sp?.fournisseur||"").trim() || (docs.find(d=>(d.fournisseur||"").trim())?.fournisseur||"").trim();
            const facture = docs.some(d=>d._type==="facture") || (!!fourn && justifs.some(d=>d._type==="facture" && nrm(d.fournisseur)===nrm(fourn) && d._camp===Y));
            const fiche = docs.some(d=>d._type==="fiche_technique");
            const certif = fourn ? etatFourn(fourn) : null;
            const ok = facture && fiche && certif && ["ok","valide"].includes(certif.k);
            return {...pr, fourn, facture, fiche, certif, ok};
          });
          const fournStock = [...new Set([...stockProduits.map(sp=>(sp.fournisseur||"").trim()), ...lignesVerif.map(l=>l.fourn)].filter(Boolean))].sort((a,b)=>a.localeCompare(b,"fr"));
          const certifsAProbleme = fournStock.map(f=>({f, e:etatFourn(f)})).filter(x=>!["ok","valide"].includes(x.e.k));
          const nbVerif = certifsAProbleme.length + lignesVerif.filter(l=>!l.ok).length;
          const ico = (v) => v ? <span style={{color:"#1a7a40",fontWeight:700}}>✓</span> : <span style={{color:"#b03a2e",fontWeight:700}}>✗</span>;
          const badgeValidite = (p) => { const e = etatCertifJustif(p); if(!e) return null; return <span style={{fontSize:"10px",background:e.bg,color:e.c,borderRadius:"8px",padding:"1px 7px",whiteSpace:"nowrap"}}>{e.txt}</span>; };
          const voirDocsProduit = (nom) => { setJustRecherche(nom); setJustCamp(""); setJustCat(""); setJustFourn(""); setView("justif_fournisseurs"); };
          const ouvrirForm = (p) => setJustForm(p ? {mode:"modif", id:p.id, _src:p._src, nom:p.nom||"", typeDoc:p._type, categorie:p._cat, campagne:p._camp||String(new Date().getFullYear()),
              fournisseur:p.fournisseur||"", produits:p.produits||"", dateFacture:p.dateFacture||"", dateValidite:p.dateValidite||""}
            : {mode:"ajout", file:null, nom:"", typeDoc:domPage==="officiel"?"officiel":"facture", categorie:justCat||JUSTIF_CATS.find(c=>c.dom===(domPage||"vigne"))?.cat||"traitements",
              campagne:justCamp||String(new Date().getFullYear()), fournisseur:"", produits:"", dateFacture:"", dateValidite:""});
          const D = JUSTIF_DOMAINES[domPage];
          const titre = domPage ? `${D.ic} ${D.lbl}` : sousPage==="justif_fournisseurs" ? "🏷 Par fournisseur" : "⚠ À vérifier pour l'audit bio";
          const btnAct = (p) => (<>
            {p._type==="facture"&&((p.entreesStock||[]).length
              ? <span title={"Ajouté au stock : "+p.entreesStock.map(e=>`${e.quantite} ${e.unite} ${e.nom} (${fmt(e.date)})`).join(", ")} style={{fontSize:"10px",background:"#e2f2e6",color:"#1a7a40",borderRadius:"8px",padding:"2px 7px",marginRight:"6px",cursor:"pointer"}} onClick={()=>preparerEntreeStock(p)}>✓ en stock</span>
              : <button type="button" style={{...s.ghostSm,fontSize:"10px",padding:"4px 8px",marginRight:"4px",borderColor:"#b8860b",color:"#7a5200"}} onClick={()=>preparerEntreeStock(p)} title="Lire la facture et ajouter les quantités au stock produits">📥 Stock</button>)}
            <button type="button" style={{...s.btnSm,fontSize:"10px",padding:"4px 8px"}} onClick={()=>p._src==="pdfFactures"?openPdfFacture(p):openPdf(p)}>Ouvrir</button>
            <button type="button" style={{...s.ghostSm,fontSize:"10px",padding:"4px 8px",marginLeft:"4px"}} onClick={()=>ouvrirForm(p)}>Modifier</button>
            <button type="button" style={{...s.ghostSm,fontSize:"10px",padding:"4px 8px",marginLeft:"4px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>supprimerJustif(p)}>Sup.</button>
          </>);
          return (
            <div>
              {/* En-tête de la sous-page */}
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",flexWrap:"wrap",gap:"10px",marginBottom:"14px"}}>
                <div>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"20px",color:"#2C3E50"}}>📎 Justificatifs — {titre}</div>
                  <div style={{fontSize:"12px",color:"#7a6840"}}>
                    {sousPage==="justif_audit" ? (nbVerif?`${nbVerif} point(s) à vérifier`:"Tout est en ordre") : `${liste.length} document(s)${justCamp?` · campagne ${justCamp}`:""}`}
                  </div>
                </div>
                <div style={{display:"flex",gap:"8px",flexWrap:"wrap",alignItems:"center"}}>
                  {sousPage==="justif_audit" ? (<>
                    <span style={{fontSize:"12px",color:"#7a6840"}}>Produits utilisés en</span>
                    <select style={{...s.sel,width:"auto",padding:"6px 10px"}} value={Y} onChange={e=>setJustVerifCamp(e.target.value)}>
                      {[...new Set([Y, ...campsDispo])].sort().reverse().map(c=><option key={c} value={c}>{c}</option>)}
                    </select>
                    <label style={{fontSize:"12px",color:"#7a6840",display:"flex",alignItems:"center",gap:"4px",cursor:"pointer"}}><input type="checkbox" checked={justVerifTout} onChange={e=>setJustVerifTout(e.target.checked)}/> tout afficher</label>
                  </>) : (<>
                    <input style={{...s.inp,width:"210px",padding:"6px 10px"}} placeholder="Rechercher…" value={justRecherche} onChange={e=>setJustRecherche(e.target.value)}/>
                    <select style={{...s.sel,width:"auto",padding:"6px 10px"}} value={justCamp} onChange={e=>setJustCamp(e.target.value)}>
                      <option value="">Toutes les campagnes</option>
                      {campsDispo.map(c=><option key={c} value={c}>Campagne {c}</option>)}
                    </select>
                    <button type="button" style={{...s.ghost,opacity:liste.length&&!justZip?1:0.5}} disabled={!liste.length||justZip} onClick={()=>telechargerZipJustifs(liste)} title="Télécharger les documents affichés dans un fichier ZIP">{justZip?"Préparation…":"⬇ ZIP"}</button>
                  </>)}
                  <button type="button" style={s.btn} onClick={()=>ouvrirForm(null)}>+ Ajouter</button>
                </div>
              </div>
              {justCat&&domPage&&(
                <div style={{display:"inline-flex",alignItems:"center",gap:"8px",background:D.bg,color:D.c,borderRadius:"14px",padding:"4px 12px",fontSize:"12px",marginBottom:"12px"}}>
                  Seulement : {JUSTIF_CATS.find(c=>c.cat===justCat)?.lbl}
                  <button type="button" onClick={()=>setJustCat("")} style={{background:"none",border:"none",color:D.c,cursor:"pointer",fontSize:"13px",padding:0}} title="Afficher tout le domaine">✕</button>
                </div>
              )}

              {/* Domaine : documents rangés par type */}
              {domPage&&(liste.length===0
                ? <div style={{...s.card,textAlign:"center",padding:"30px",color:"#9a8870"}}>Aucun document{justCamp?` pour la campagne ${justCamp}`:""}. Ajoutez-en avec « + Ajouter ».</div>
                : Object.entries(JUSTIF_TYPES).map(([tk,t])=>{
                    const docs = liste.filter(p=>p._type===tk); if(!docs.length) return null;
                    const plusieursCats = new Set(liste.map(p=>p._cat)).size>1;
                    return (
                      <div key={tk} style={{...s.card,padding:0,marginBottom:"14px",overflow:"auto"}}>
                        <div style={{padding:"10px 14px",fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50",borderBottom:"0.5px solid #e0d4bc"}}>{t.ic} {t.lbl} <span style={{fontSize:"12px",color:"#9a8870"}}>({docs.length})</span></div>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px",tableLayout:"fixed",minWidth:"760px"}}>
                          <colgroup><col style={{width:"100px"}}/><col/>{plusieursCats&&<col style={{width:"170px"}}/>}<col style={{width:"160px"}}/><col style={{width:"60px"}}/><col style={{width:"200px"}}/><col style={{width:"290px"}}/></colgroup>
                          <tbody>
                            {docs.map(p=>(
                              <tr key={p._src+p.id} style={{borderTop:"0.5px solid #eee4d0",verticalAlign:"top"}}>
                                <td style={{padding:"7px 12px",whiteSpace:"nowrap",color:"#6a5838"}}>{p._date?fmt(p._date):"-"}</td>
                                <td style={{padding:"7px 9px"}}><div style={{fontWeight:500,color:"#1a1205",wordBreak:"break-word"}}>{p.nom||"(sans nom)"}</div>{p.produits&&<div style={{fontSize:"10px",color:"#7a6840"}}>Produits : {p.produits}</div>}</td>
                                {plusieursCats&&<td style={{padding:"7px 9px",whiteSpace:"nowrap"}}><span style={{fontSize:"10px",background:D.bg,color:D.c,borderRadius:"8px",padding:"1px 7px"}}>{p._catLbl}</span></td>}
                                <td style={{padding:"7px 9px",color:"#4a3c24"}}>{p.fournisseur||""}</td>
                                <td style={{padding:"7px 9px",fontFamily:"monospace",color:"#7a6840"}}>{p._camp}</td>
                                <td style={{padding:"7px 9px"}}>{badgeValidite(p)}</td>
                                <td style={{padding:"7px 12px",whiteSpace:"nowrap",textAlign:"right"}}>{btnAct(p)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  }))}

              {/* Par fournisseur */}
              {sousPage==="justif_fournisseurs"&&(
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(300px,1fr))",gap:"12px"}}>
                  {[...new Set([...liste.map(p=>(p.fournisseur||"").trim()||"(fournisseur non renseigné)"), ...(!q&&!justCamp?fournStock:[])])].sort((a,b)=>a.localeCompare(b,"fr")).map(f=>{
                    const docs = liste.filter(p=>((p.fournisseur||"").trim()||"(fournisseur non renseigné)")===f);
                    const e = f.startsWith("(") ? null : etatFourn(f);
                    return (
                      <div key={f} style={{...s.card,borderLeft:`3px solid ${e?e.c:"#d4c4a0"}`}}>
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:"8px",marginBottom:"6px"}}>
                          <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50"}}>{f}</div>
                          {e&&<span style={{fontSize:"10px",background:e.bg,color:e.c,borderRadius:"8px",padding:"1px 7px",whiteSpace:"nowrap"}}>{e.txt}</span>}
                        </div>
                        <div style={{fontSize:"11px",color:"#7a6840",marginBottom:"6px"}}>{Object.entries(JUSTIF_TYPES).map(([k,t])=>{ const n=docs.filter(p=>p._type===k).length; return n?`${t.ic} ${n} ${t.lbl.toLowerCase()}`:null; }).filter(Boolean).join(" · ")||"Aucun document"}</div>
                        {docs.map(p=>(
                          <div key={p._src+p.id} style={{display:"flex",alignItems:"center",gap:"6px",padding:"4px 0",borderTop:"0.5px solid #eee4d0",fontSize:"11px"}}>
                            <span>{JUSTIF_TYPES[p._type]?.ic}</span>
                            <span style={{flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={p.nom}>{p.nom}</span>
                            <span style={{color:"#9a8870",whiteSpace:"nowrap"}}>{p._date?fmt(p._date):""}</span>
                            <button type="button" style={{...s.ghostSm,fontSize:"10px",padding:"2px 6px"}} onClick={()=>p._src==="pdfFactures"?openPdfFacture(p):openPdf(p)}>Ouvrir</button>
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* À vérifier pour l'audit bio */}
              {sousPage==="justif_audit"&&(
                <div style={s.card}>
                  <div style={{fontSize:"12px",fontWeight:600,color:"#7a5200",margin:"0 0 6px"}}>Certificats bio des fournisseurs</div>
                  {(justVerifTout ? fournStock.map(f=>({f, e:etatFourn(f)})) : certifsAProbleme).length===0
                    ? <div style={{fontSize:"12px",color:"#1a7a40"}}>Tous les fournisseurs ont un certificat bio valide.</div>
                    : <div style={{display:"flex",gap:"6px",flexWrap:"wrap"}}>
                        {(justVerifTout ? fournStock.map(f=>({f, e:etatFourn(f)})) : certifsAProbleme).map(({f,e})=>(
                          <button key={f} type="button" onClick={()=>{ setJustRecherche(f); setJustCamp(""); setView("justif_fournisseurs"); }} title="Voir les documents de ce fournisseur"
                            style={{display:"inline-flex",flexDirection:"column",alignItems:"flex-start",gap:"2px",background:e.bg,color:e.c,border:"none",borderRadius:"6px",padding:"5px 10px",cursor:"pointer",textAlign:"left"}}>
                            <span style={{fontSize:"12px",fontWeight:600}}>{f}</span><span style={{fontSize:"10px"}}>{e.txt}</span>
                          </button>
                        ))}
                      </div>}
                  <div style={{fontSize:"12px",fontWeight:600,color:"#7a5200",margin:"16px 0 6px"}}>Produits utilisés en {Y} ({prodsUtilises.length}) : facture, fiche technique et certificat du fournisseur</div>
                  {prodsUtilises.length===0 ? <div style={{fontSize:"12px",color:"#9a8870"}}>Aucun produit saisi pour {Y} (traitements, biodynamie, amendements, vendanges, mouvements, tirages).</div>
                  : (justVerifTout ? lignesVerif : lignesVerif.filter(l=>!l.ok)).length===0 ? <div style={{fontSize:"12px",color:"#1a7a40"}}>Tous les produits utilisés ont leurs justificatifs.</div>
                  : <div style={{border:"0.5px solid #e0d4bc",borderRadius:"6px",overflow:"auto"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead style={{background:"#F0EDE8"}}><tr>{["Produit","Utilisé dans","Fournisseur","Facture","Fiche technique","Certificat bio"].map(h=>th(h))}</tr></thead>
                        <tbody>
                          {(justVerifTout ? lignesVerif : lignesVerif.filter(l=>!l.ok)).map(l=>(
                            <tr key={l.cle} style={{borderTop:"0.5px solid #eee4d0",cursor:"pointer"}} title="Voir les documents qui citent ce produit" onClick={()=>voirDocsProduit(l.nom)}>
                              <td style={{padding:"6px 9px",fontWeight:600,color:"#2C3E50"}}>{l.nom}</td>
                              <td style={{padding:"6px 9px",fontSize:"11px",color:"#7a6840"}}>{l.usages.join(", ")}</td>
                              <td style={{padding:"6px 9px",fontSize:"11px"}}>{l.fourn||<span style={{color:"#c47800"}}>non renseigné</span>}</td>
                              <td style={{padding:"6px 9px",textAlign:"center"}}>{ico(l.facture)}</td>
                              <td style={{padding:"6px 9px",textAlign:"center"}}>{ico(l.fiche)}</td>
                              <td style={{padding:"6px 9px"}}>{l.certif ? <span style={{fontSize:"10px",background:l.certif.bg,color:l.certif.c,borderRadius:"8px",padding:"1px 7px",whiteSpace:"nowrap"}}>{l.certif.txt}</span> : <span style={{fontSize:"10px",color:"#c47800"}}>fournisseur inconnu</span>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>}
                  <div style={{fontSize:"10px",color:"#9a8870",marginTop:"8px",lineHeight:1.5}}>Un document est rattaché à un produit quand le nom du produit figure dans son champ « Produits » ou dans son nom. Une facture du fournisseur datée de la campagne compte aussi. Cliquez sur une ligne pour voir les documents correspondants.</div>
                </div>
              )}

              {/* Facture → entrées en stock */}
              {stockFact&&(()=>{
                const st = stockFact; const maj = (key,ch) => setStockFact(x=>({...x, lignes:x.lignes.map(l=>l.key===key?{...l,...ch}:l)}));
                const deja = (st.doc.entreesStock||[]);
                const nbSel = st.lignes.filter(l=>l.inclure && l.produitId && parseFloat(String(l.quantite).replace(",","."))>0).length;
                return (
                  <div style={{position:"fixed",inset:0,background:"rgba(30,20,5,0.45)",zIndex:1000,display:"flex",alignItems:"flex-start",justifyContent:"center",padding:"40px 14px",overflow:"auto"}} onClick={()=>setStockFact(null)}>
                    <div style={{...s.card,maxWidth:"980px",width:"100%"}} onClick={e=>e.stopPropagation()}>
                      <div style={{display:"flex",justifyContent:"space-between",gap:"10px",alignItems:"flex-start"}}>
                        <div>
                          <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>📥 Ajouter au stock produits</div>
                          <div style={{fontSize:"11px",color:"#9a8870"}}>{st.doc.nom}{st.doc.fournisseur?` · ${st.doc.fournisseur}`:""}{st.doc._date?` · ${fmt(st.doc._date)}`:""}</div>
                        </div>
                        <button type="button" style={s.ghostSm} onClick={()=>st.doc._src==="pdfFactures"?openPdfFacture(st.doc):openPdf(st.doc)}>Voir la facture</button>
                      </div>
                      {deja.length>0&&<div style={{background:"#fff4e0",border:"1px solid #e0c080",borderRadius:"6px",padding:"7px 10px",fontSize:"12px",color:"#7a5200",margin:"10px 0"}}>
                        ⚠ Cette facture a déjà été ajoutée au stock : {deja.map(e=>`${e.quantite} ${e.unite} ${e.nom} (${fmt(e.date)})`).join(", ")}. N'ajoutez que ce qui manque.</div>}
                      {st.chargement ? <div style={{padding:"24px",textAlign:"center",color:"#7a6840"}}>Lecture de la facture…</div> : (<>
                        {st.erreur&&<div style={{fontSize:"12px",color:"#b03a2e",margin:"10px 0"}}>La facture n'a pas pu être lue ({st.erreur}). Vous pouvez saisir les quantités à la main.</div>}
                        {!st.erreur&&st.nbLignesTexte===0&&<div style={{fontSize:"12px",color:"#a0520a",margin:"10px 0"}}>Aucun texte lisible : cette facture est sans doute scannée (image). Saisissez les quantités à la main.</div>}
                        {!st.erreur&&st.nbLignesTexte>0&&st.lignes.length===0&&<div style={{fontSize:"12px",color:"#a0520a",margin:"10px 0"}}>Aucun produit de votre stock n'a été reconnu sur cette facture. Ajoutez les lignes à la main (ou créez d'abord le produit dans Vigne › Stock Produits).</div>}
                        <div style={{fontSize:"11px",color:"#7a6840",margin:"10px 0 6px"}}>Vérifiez chaque quantité : elle est exprimée dans l'unité du produit en stock (nombre × conditionnement).</div>
                        <div style={{border:"0.5px solid #e0d4bc",borderRadius:"6px",overflow:"auto"}}>
                          <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                            <thead style={{background:"#F0EDE8"}}><tr>{["","Ligne de la facture","Produit du stock","Quantité à ajouter","Stock actuel → après"].map((h,i)=><th key={i} style={{textAlign:"left",padding:"7px 9px",fontSize:"10px",letterSpacing:"0.05em",textTransform:"uppercase",color:"#8a7248",fontWeight:600}}>{h}</th>)}</tr></thead>
                            <tbody>
                              {st.lignes.map(l=>{ const sp=stockProduits.find(x=>x.id===l.produitId); const q=parseFloat(String(l.quantite).replace(",",".")); const avant=parseFloat(sp?.stockActuel)||0; return (
                                <tr key={l.key} style={{borderTop:"0.5px solid #eee4d0",opacity:l.inclure?1:0.5,verticalAlign:"top"}}>
                                  <td style={{padding:"6px 9px"}}><input type="checkbox" checked={l.inclure} onChange={e=>maj(l.key,{inclure:e.target.checked})}/></td>
                                  <td style={{padding:"6px 9px",fontSize:"11px",color:"#6a5838",fontFamily:"monospace",maxWidth:"340px",wordBreak:"break-word"}}>{l.texte||<i style={{color:"#9a8870"}}>ligne ajoutée à la main</i>}{l.detail&&<div style={{color:"#9a8870"}}>lu : {l.detail}</div>}</td>
                                  <td style={{padding:"6px 9px"}}><select style={{...s.sel,padding:"4px 6px",fontSize:"12px"}} value={l.produitId||""} onChange={e=>maj(l.key,{produitId:e.target.value})}>
                                    <option value="">— choisir —</option>{[...stockProduits].sort((a,b)=>a.nom.localeCompare(b.nom,"fr")).map(x=><option key={x.id} value={x.id}>{x.nom}</option>)}</select></td>
                                  <td style={{padding:"6px 9px",whiteSpace:"nowrap"}}><input style={{...s.inp,width:"90px",padding:"4px 6px"}} inputMode="decimal" value={l.quantite} onChange={e=>maj(l.key,{quantite:e.target.value, inclure:true})}/> <span style={{color:"#7a6840"}}>{sp?.unite||""}</span></td>
                                  <td style={{padding:"6px 9px",fontFamily:"monospace",whiteSpace:"nowrap",color:"#4a3c24"}}>{sp?`${avant} → ${q>0?Math.round((avant+q)*100)/100:avant} ${sp.unite||""}`:"-"}</td>
                                </tr>
                              ); })}
                            </tbody>
                          </table>
                        </div>
                        <button type="button" style={{...s.ghostSm,marginTop:"8px"}} onClick={()=>setStockFact(x=>({...x, lignes:[...x.lignes, {key:"m"+Date.now(), texte:"", produitId:"", quantite:"", detail:"", inclure:true}]}))}>+ Ajouter une ligne</button>
                      </>)}
                      <div style={{display:"flex",justifyContent:"flex-end",gap:"8px",marginTop:"14px"}}>
                        <button type="button" style={s.ghost} onClick={()=>setStockFact(null)}>Annuler</button>
                        <button type="button" style={{...s.btn,opacity:nbSel?1:0.5}} disabled={!nbSel} onClick={validerEntreeStock}>Ajouter au stock ({nbSel})</button>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* Formulaire d'ajout / de modification */}
              {justForm&&(()=>{
                const f = justForm; const maj = (ch) => setJustForm(x=>({...x,...ch}));
                const catInfo = JUSTIF_CATS.find(c=>c.cat===f.categorie);
                const officiel = catInfo?.dom==="officiel";
                const typesPossibles = officiel ? ["officiel"] : f.categorie==="analyses_labo" ? ["bulletin_analyse"] : Object.keys(JUSTIF_TYPES).filter(k=>!["officiel","bulletin_analyse"].includes(k));
                const typeEff = typesPossibles.includes(f.typeDoc) ? f.typeDoc : typesPossibles[0];
                const valider = () => {
                  if(f.mode==="ajout" && !f.file) return alert("Choisissez un fichier PDF.");
                  if(["facture","certificat_bio"].includes(typeEff) && !f.fournisseur.trim()) return alert("Indiquez le fournisseur.");
                  if(f.mode==="ajout"){
                    uploadPdf(f.file, f.campagne, f.nom.trim()||f.file.name.replace(/\.pdf$/i,""), f.categorie,
                      {typeDoc: officiel ? f.categorie : typeEff, fournisseur:f.fournisseur, dateValidite: typeEff==="certificat_bio"?f.dateValidite:"",
                       dateFacture: typeEff==="facture"?(f.dateFacture||""):(f.dateFacture||undefined), produits:(f.produits||"").trim()});
                  } else enregistrerModifJustif({...f, typeDoc: officiel ? f.categorie : typeEff});
                  setJustForm(null);
                };
                return (
                  <div style={{position:"fixed",inset:0,background:"rgba(30,20,5,0.45)",zIndex:1000,display:"flex",alignItems:"flex-start",justifyContent:"center",padding:"40px 14px",overflow:"auto"}} onClick={()=>setJustForm(null)}>
                    <div style={{...s.card,maxWidth:"640px",width:"100%"}} onClick={e=>e.stopPropagation()}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50",marginBottom:"12px"}}>{f.mode==="ajout"?"Ajouter un justificatif":"Modifier le classement"}</div>
                      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"10px"}}>
                        {f.mode==="ajout"&&<div style={{gridColumn:"1 / -1"}}><label style={s.lbl}>Fichier PDF (max ~700 Ko)</label>
                          <input type="file" accept=".pdf,application/pdf" style={s.inp} onChange={e=>{ const fi=e.target.files?.[0]||null; maj({file:fi, nom: f.nom || (fi?fi.name.replace(/\.pdf$/i,""):"")}); }}/></div>}
                        <div style={{gridColumn:"1 / -1"}}><label style={s.lbl}>Nom du document</label><input style={s.inp} value={f.nom} onChange={e=>maj({nom:e.target.value})}/></div>
                        <div><label style={s.lbl}>Classement</label>
                          <select style={s.sel} value={f.categorie} onChange={e=>maj({categorie:e.target.value})}>
                            {Object.entries(JUSTIF_DOMAINES).map(([dk,d])=>(
                              <optgroup key={dk} label={d.lbl}>{JUSTIF_CATS.filter(c=>c.dom===dk).map(c=><option key={c.cat} value={c.cat}>{c.lbl}</option>)}</optgroup>
                            ))}
                          </select></div>
                        <div><label style={s.lbl}>Type</label>
                          <select style={s.sel} value={typeEff} onChange={e=>maj({typeDoc:e.target.value})} disabled={typesPossibles.length===1}>
                            {typesPossibles.map(k=><option key={k} value={k}>{JUSTIF_TYPES[k].ic} {JUSTIF_TYPES[k].lbl}</option>)}
                          </select></div>
                        <div><label style={s.lbl}>Campagne</label>
                          <input style={s.inp} type="number" min="2000" max="2100" value={f.campagne} onChange={e=>maj({campagne:e.target.value})}/></div>
                        <div><label style={s.lbl}>Fournisseur{["facture","certificat_bio"].includes(typeEff)?" *":""}</label>
                          <input style={s.inp} list="justif-fourn" value={f.fournisseur} onChange={e=>maj({fournisseur:e.target.value})}/>
                          <datalist id="justif-fourn">{fournDispo.map(x=><option key={x} value={x}/>)}</datalist></div>
                        {typeEff==="facture"&&<div><label style={s.lbl}>Date de la facture</label><input type="date" style={s.inp} value={f.dateFacture} onChange={e=>maj({dateFacture:e.target.value})}/></div>}
                        {typeEff==="certificat_bio"&&<div><label style={s.lbl}>Valide jusqu'au</label><input type="date" style={s.inp} value={f.dateValidite} onChange={e=>maj({dateValidite:e.target.value})}/></div>}
                        {!officiel&&f.categorie!=="analyses_labo"&&<div style={{gridColumn:"1 / -1"}}><label style={s.lbl}>Produits concernés (séparés par des virgules)</label>
                          <input style={s.inp} list="justif-prods" value={f.produits} placeholder="ex. Héliocuivre, Bouillie bordelaise" onChange={e=>maj({produits:e.target.value})}/>
                          <datalist id="justif-prods">{stockProduits.map(sp=><option key={sp.id} value={sp.nom}/>)}</datalist></div>}
                      </div>
                      {f.categorie==="analyses_labo"&&f.mode==="ajout"&&<div style={{fontSize:"11px",color:"#7a6840",marginTop:"8px"}}>Pour enregistrer aussi les valeurs d'analyses, importez plutôt le bulletin depuis l'onglet Analyses.</div>}
                      <div style={{display:"flex",justifyContent:"flex-end",gap:"8px",marginTop:"14px"}}>
                        <button type="button" style={s.ghost} onClick={()=>setJustForm(null)}>Annuler</button>
                        <button type="button" style={{...s.btn,opacity:uploadingPdf?0.6:1}} disabled={uploadingPdf} onClick={valider}>{f.mode==="ajout"?(uploadingPdf?"Envoi…":"Ajouter"):"Enregistrer"}</button>
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
          );
        })()}

        {view==="analyses" && (()=>{
          const campEnCours = vendangeEnCours();
          const annees = [...new Set([campEnCours, ...analyses.map(a=>campagneAnneeDe(a.date)).filter(Boolean)])].sort((a,b)=>b-a);
          const camp = anaCamp || campEnCours;
          const auj = new Date().toISOString().slice(0,10);
          const listeC = analyses.filter(a=>campagneAnneeDe(a.date)===camp).sort(triDateAna);
          const paramsC = clesParams(listeC);
          const infoP = (k) => infoParam(k, listeC.find(a=>a.libelles?.[k]));
          // ---- Types de suivi : proposés d'après les analyses présentes dans la campagne ----
          const aSucres = listeC.some(a=>a.valeurs?.sucres!=null), aSo2l = listeC.some(a=>a.valeurs?.so2l!=null);
          const SUIVIS = {
            malo: {lbl:"Malo", titre:"Fermentation malolactique", k:"malique", estConcerne:estAnaMalo, classe:statutMaloDe, classes:STATUTS_MALO, source:sourceStatutMalo, fini:"terminee"},
            fa:   {lbl:"FA", titre:"Fermentation alcoolique", k:aSucres?"sucres":"densite", estConcerne:estAnaFa, classe:statutFaDe, classes:STATUTS_FA, source:sourceStatutFa, fini:"terminee"},
            av:   {lbl:"Volatile", titre:"Acidité volatile", k:"av", estConcerne:a=>a.valeurs?.av!=null,
                   classe:a=>a.valeurs.av>=seuilsAna.avMax?"alerte":a.valeurs.av>=seuilsAna.avVigilance?"vigilance":"normale",
                   classes:{normale:{lbl:`Normale (< ${seuilsAna.avVigilance})`,ic:"🟢",c:"#1a7a40",bg:"#e2f2e6"}, vigilance:{lbl:`Vigilance (≥ ${seuilsAna.avVigilance})`,ic:"🟠",c:"#a0520a",bg:"#fbe6d0"}, alerte:{lbl:`Alerte (≥ ${seuilsAna.avMax})`,ic:"🔴",c:"#b03a2e",bg:"#fbe9e7"}},
                   source:()=>`seuils : vigilance ${seuilsAna.avVigilance}, alerte ${seuilsAna.avMax}`, fini:null},
            so2:  {lbl:"SO₂", titre:"SO₂ libre / total", k:aSo2l?"so2l":"so2t", estConcerne:a=>a.valeurs?.so2t!=null||a.valeurs?.so2l!=null,
                   classe:a=>{ const v=a.valeurs; if(v.so2l!=null && v.so2l<seuilsAna.so2lMin) return "bas"; if(v.so2t!=null && v.so2t>=seuilsAna.so2tMax) return "eleve"; return "correct"; },
                   classes:{bas:{lbl:`SO₂ libre bas (< ${seuilsAna.so2lMin})`,ic:"🟠",c:"#a0520a",bg:"#fbe6d0"}, correct:{lbl:"Correct",ic:"🟢",c:"#1a7a40",bg:"#e2f2e6"}, eleve:{lbl:`SO₂ total élevé (≥ ${seuilsAna.so2tMax})`,ic:"🔴",c:"#b03a2e",bg:"#fbe9e7"}},
                   source:()=>`seuils : SO₂ libre < ${seuilsAna.so2lMin}, SO₂ total ≥ ${seuilsAna.so2tMax}`, fini:null},
          };
          const dispos = Object.keys(SUIVIS).filter(m=>listeC.some(SUIVIS[m].estConcerne));
          // Suivi par défaut : d'après le type du dernier bulletin (« Bilan Malo », « Suivi FA »…)
          const typeDernier = [...listeC].reverse().find(a=>a.type && a.type!=="Saisie manuelle")?.type || "";
          const modeAuto = (/malo/i.test(typeDernier) && dispos.includes("malo")) ? "malo"
            : (/\bFA\b|alcoolique|sucre|densit/i.test(typeDernier) && dispos.includes("fa")) ? "fa"
            : (/volatil/i.test(typeDernier) && dispos.includes("av")) ? "av"
            : (/SO2|sulf/i.test(typeDernier) && dispos.includes("so2")) ? "so2"
            : (dispos[0] || (paramsC[0] ? `p:${paramsC[0]}` : "malo"));
          const modeValide = (m) => !!m && (dispos.includes(m) || (m.startsWith("p:") && paramsC.includes(m.slice(2))));
          const mode = modeValide(anaMode) ? anaMode : modeAuto;
          const S = SUIVIS[mode] || (()=>{ const k=mode.slice(2); const ip=infoP(k); return {lbl:ip.court, titre:ip.lbl, k, estConcerne:a=>a.valeurs?.[k]!=null, classe:()=>null, classes:{}, source:()=>"", fini:null}; })();
          const avecClasses = Object.keys(S.classes).length>0;
          const ipS = infoP(S.k);
          const valSuivie = (a) => mode==="so2" && a.valeurs?.so2l!=null && a.valeurs?.so2t!=null ? `${fmtValAna(a,"so2l")} / ${fmtValAna(a,"so2t")}` : fmtValAna(a, S.k);
          // ---- Une ligne par fût ayant ce type d'analyse ----
          const listeS = listeC.filter(S.estConcerne);
          const parFut = {};
          listeS.forEach(a=>{ (parFut[a.futId] ||= []).push(a); });
          // Date d'analyse choisie : on ne garde que les fûts analysés ce jour-là, avec les valeurs de ce jour
          const datesCamp = [...new Set(listeC.map(a=>String(a.date).slice(0,10)))].sort().reverse();
          const dateSel = datesCamp.includes(anaDate) ? anaDate : "";
          const dates = dateSel ? [dateSel] : [...new Set(listeS.map(a=>String(a.date).slice(0,10)))].sort();
          const lignes = Object.entries(parFut).filter(([futId, as])=>!dateSel || as.some(a=>String(a.date).slice(0,10)===dateSel)).map(([futId, as])=>{
            const der = dateSel ? as.filter(a=>String(a.date).slice(0,10)===dateSel).pop() : as[as.length-1];
            const st = avecClasses ? S.classe(der) : null;
            const t = tonneaux.find(x=>x.id===futId);
            const c = campagneAnalyse(der);
            const re = (S.fini==null || st!==S.fini) ? dateReanalyse(der) : null;
            return {futId, as, der, st, t, vin: c?.identifie ? c.nom : (der.designation || c?.nom || ""), al:alertesAnalyse(der), re};
          });
          const compte = (k) => lignes.filter(l=>(l.st||"inconnu")===k).length;
          const q = anaRecherche.trim().toLowerCase();
          const visibles = lignes.filter(l=>{
            if(avecClasses && anaFiltreStatut && (l.st||"inconnu")!==anaFiltreStatut) return false;
            if(anaAlertesSeul && !l.al.length && !(l.re && l.re<=auj)) return false;
            if(anaPleins && (!l.t || futEstVide(l.t))) return false;
            if(q && !`${l.futId} ${nomContenantAna(l.futId)} ${l.vin} ${l.der.designation||""} ${l.der.refVin||""}`.toLowerCase().includes(q)) return false;
            return true;
          });
          const ordreSt = Object.fromEntries(Object.keys(S.classes).map((k,i)=>[k,i]));
          const vNum = (l,k) => l.der.valeurs?.[k] ?? -1;
          const tri = anaTri==="malique" ? "valeur" : (anaTri==="statut" && !avecClasses ? "fut" : anaTri);
          visibles.sort((a,b)=> tri==="valeur" ? vNum(b,S.k)-vNum(a,S.k)
            : tri==="av" ? vNum(b,"av")-vNum(a,"av")
            : tri==="statut" ? ((ordreSt[a.st]??-1)-(ordreSt[b.st]??-1)) || numFutTri(a.futId)-numFutTri(b.futId)
            : numFutTri(a.futId)-numFutTri(b.futId) || String(a.futId).localeCompare(String(b.futId)));
          const futsVisibles = new Set(visibles.map(l=>l.futId));
          // Liste complète / export : mêmes filtres de recherche, sans tenir compte du type de suivi
          const filtreListe = (a) => { const t=tonneaux.find(x=>x.id===a.futId); if(anaPleins && (!t || futEstVide(t))) return false;
            if(dateSel && String(a.date).slice(0,10)!==dateSel) return false;
            return !q || `${a.futId} ${nomContenantAna(a.futId)} ${a.designation||""} ${a.refVin||""} ${campagneAnalyse(a)?.nom||""}`.toLowerCase().includes(q); };
          // Autres valeurs de la dernière analyse (colonnes adaptées à ce que le labo a mesuré)
          const exclus = mode==="so2" ? ["so2l","so2t"] : [S.k];
          const colsDer = paramsC.filter(k=>!exclus.includes(k) && lignes.some(l=>l.der.valeurs?.[k]!=null)).slice(0,6);
          const valsS = lignes.map(l=>l.der.valeurs?.[S.k]).filter(v=>v!=null);
          const bulletins = pdfDocs.filter(p=>p.categorie==="analyses_labo" && String(p.campagne)===String(camp)).sort((a,b)=>String(b.dateFacture||"").localeCompare(String(a.dateFacture||"")));
          const nbAlertes = lignes.filter(l=>l.al.length || (l.re && l.re<=auj)).length;
          // Un clic sur un fût affiche tout son historique d'analyses dans « Toutes les analyses »
          const ouvrirFut = (futId) => { setAnaRecherche(String(futId)); setAnaOnglet("liste"); };
          const aMaloC = dispos.includes("malo"), aFaC = dispos.includes("fa");
          const exporterCsvAnalyses = () => telechargerCSV(`analyses_campagne_${camp}.csv`, [
            ["fut","vin","date","labo","rapport","type","echantillon","ref_labo", ...paramsC.map(k=>{ const ip=infoP(k); return ip.lbl+(ip.u?` (${ip.u})`:""); }), "statut_malo","statut_FA","commentaires"],
            ...listeC.filter(filtreListe).map(a=>[nomContenantAna(a.futId), campagneAnalyse(a)?.nom||a.designation||"", a.date, a.labo, a.rapport, a.type||"", a.echantillon, a.refVin,
              ...paramsC.map(k=>a.bruts?.[k] || (a.valeurs?.[k]!=null?String(a.valeurs[k]).replace(".",","):"")),
              STATUTS_MALO[statutMaloDe(a)]?.lbl||"", STATUTS_FA[statutFaDe(a)]?.lbl||"", (a.commentaires||[]).join(" | ")])]);
          const th = (h, extra={}) => <th key={extra.k||(typeof h==="string"?h:"")} style={{textAlign:"left",padding:"7px 8px",fontSize:"10px",letterSpacing:"0.05em",textTransform:"uppercase",color:"#8a7248",fontWeight:600,whiteSpace:"nowrap",...extra.style}} title={extra.title}>{h}</th>;
          const chip = (k, lbl, n, m, actif, onClick) => (
            <button key={k||"tous"} type="button" onClick={onClick||(()=>{ setAnaFiltreStatut(k); setAnaAlertesSeul(false); })}
              style={{border:`1.5px solid ${(actif!==undefined?actif:(anaFiltreStatut===k&&!anaAlertesSeul))?m.c:"transparent"}`,background:m.bg,color:m.c,borderRadius:"8px",padding:"6px 14px",cursor:"pointer",textAlign:"left",minWidth:"86px"}}>
              <div style={{fontSize:"20px",fontWeight:700,fontFamily:"monospace",lineHeight:1.1}}>{n}</div>
              <div style={{fontSize:"11px",whiteSpace:"nowrap"}}>{m.ic} {lbl}</div>
            </button>
          );
          const choisirMode = (m) => { setAnaMode(m); setAnaFiltreStatut(""); setAnaAlertesSeul(false); };
          return (
            <div>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",flexWrap:"wrap",gap:"10px",marginBottom:"14px"}}>
                <div>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"20px",color:"#2C3E50"}}>🧪 Analyses des vins</div>
                  <div style={{fontSize:"12px",color:"#7a6840"}}>Campagne {camp} : {listeC.length} analyse(s) · {new Set(listeC.map(a=>a.futId)).size} fût(s) / cuve(s) analysé(s) · {bulletins.length} bulletin(s)</div>
                </div>
                <div style={{display:"flex",gap:"8px",flexWrap:"wrap",alignItems:"center",justifyContent:"flex-end"}}>
                  <select style={{...s.sel,width:"auto"}} value={camp} onChange={e=>{ setAnaCamp(parseInt(e.target.value)); setAnaFiltreStatut(""); setAnaDate(""); }}>
                    {annees.map(a=><option key={a} value={a}>Campagne {a}{a===campEnCours?" (en cours)":""}</option>)}
                  </select>
                  <label style={{...s.btn,display:"inline-flex",alignItems:"center",gap:"6px",opacity:importAnaEnCours?0.6:1,cursor:importAnaEnCours?"wait":"pointer"}}>
                    {importAnaEnCours?"Lecture du PDF…":"↑ Importer un bulletin (PDF)"}
                    <input type="file" accept="application/pdf,.pdf" style={{display:"none"}} disabled={importAnaEnCours} onChange={e=>{ const f=e.target.files?.[0]; e.target.value=""; importerBulletinAnalyses(f); }}/>
                  </label>
                  <button type="button" style={{...s.ghost,...(showSaisieAna?{borderColor:"#185FA5",color:"#185FA5"}:{})}} onClick={()=>{setShowSaisieAna(v=>!v);setShowSeuilsAna(false);}}>+ Saisie manuelle</button>
                  <button type="button" style={{...s.ghost,...(showSeuilsAna?{borderColor:"#8B7355",color:"#5a4a30"}:{})}} onClick={()=>{setShowSeuilsAna(v=>!v);setShowSaisieAna(false);}}>⚙ Seuils d'alerte</button>
                  <button type="button" style={s.ghost} onClick={exporterCsvAnalyses} disabled={!listeC.length}>Exporter (CSV)</button>
                </div>
              </div>

              {showSeuilsAna&&(
                <div style={{...s.card,marginBottom:"14px",borderLeft:"3px solid #8B7355"}}>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50",marginBottom:"10px"}}>Seuils d'alerte et de fin de fermentation</div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(200px,1fr))",gap:"12px"}}>
                    {[["avVigilance","Volatile : vigilance ≥ (g H₂SO₄/L)","0.01"],["avMax","Volatile : alerte ≥ (g H₂SO₄/L)","0.01"],["so2lMin","SO₂ libre bas < (mg/L)","1"],["so2tMax","SO₂ total élevé ≥ (mg/L)","1"],["phMin","Alerte pH <","0.01"],
                      ["maloFinie","Malo terminée si malique ≤ (g/L)","0.1"],["sucresFinFa","FA terminée si sucres ≤ (g/L)","0.1"]].map(([k,l,st])=>(
                      <div key={k+"_"+seuilsAna[k]}><label style={s.lbl}>{l}</label>
                        <input type="number" step={st} style={s.inp} defaultValue={seuilsAna[k]} onBlur={e=>{ const v=parseFloat(String(e.target.value).replace(",",".")); if(!isNaN(v) && v!==seuilsAna[k]) enregistrerSeuilsAna({[k]:v}); }}/></div>
                    ))}
                  </div>
                  <div style={{fontSize:"11px",color:"#9a8870",marginTop:"8px",lineHeight:1.5}}>Le statut écrit par le labo (malo ou FA) est toujours prioritaire. Sans commentaire du labo, la malo est considérée comme terminée quand l'acide malique est sous son seuil (ou « &lt;0.2 »), et la FA quand les sucres sont sous le leur. Les commentaires du labo qui signalent un problème (volatile élevée, pH trop bas…) sont aussi remontés en alerte.</div>
                </div>
              )}

              {showSaisieAna&&(
                <div style={{...s.card,marginBottom:"14px",borderLeft:"3px solid #185FA5"}}>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50",marginBottom:"10px"}}>Saisie manuelle d'une analyse <span style={{fontSize:"11px",color:"#9a8870"}}>(ne remplissez que ce qui a été mesuré)</span></div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))",gap:"10px"}}>
                    <div><label style={s.lbl}>Fût / cuve</label>
                      <select style={s.sel} value={anaForm.futId} onChange={e=>setAnaForm(f=>({...f,futId:e.target.value}))}>
                        <option value="">— choisir —</option>
                        <optgroup label="Fûts">{[...tonneaux].sort((a,b)=>numFutTri(a.id)-numFutTri(b.id)).map(t=><option key={t.id} value={t.id}>{t.id}{t.denomination?` — ${t.denomination}`:""}</option>)}</optgroup>
                        {cuvesCuverie.length>0&&<optgroup label="Cuves">{cuvesCuverie.map(c=><option key={c.id} value={"cuve_"+c.id}>{c.nom||c.id}</option>)}</optgroup>}
                      </select></div>
                    <div><label style={s.lbl}>Date</label><input type="date" style={s.inp} value={anaForm.date} onChange={e=>setAnaForm(f=>({...f,date:e.target.value}))}/></div>
                    <div><label style={s.lbl}>Laboratoire</label><input style={s.inp} value={anaForm.labo} placeholder="IOC Épernay, chai…" onChange={e=>setAnaForm(f=>({...f,labo:e.target.value}))}/></div>
                    <div><label style={s.lbl}>Type d'analyse</label><input style={s.inp} value={anaForm.type} placeholder="Suivi FA, Bilan Malo…" onChange={e=>setAnaForm(f=>({...f,type:e.target.value}))}/></div>
                    {PARAMS_ANALYSE.map(p=>(
                      <div key={p.k}><label style={s.lbl}>{p.lbl}{p.u?` (${p.u})`:""}</label>
                        <input style={s.inp} inputMode="decimal" placeholder={p.k==="malique"?"ex. 1,4 ou <0,2":""} value={anaForm[p.k]||""} onChange={e=>setAnaForm(f=>({...f,[p.k]:e.target.value}))}/></div>
                    ))}
                    <div><label style={s.lbl}>Malo</label>
                      <select style={s.sel} value={anaForm.statut} onChange={e=>setAnaForm(f=>({...f,statut:e.target.value}))}>
                        <option value="">— d'après le malique —</option>
                        {Object.entries(STATUTS_MALO).map(([k,m])=><option key={k} value={k}>{m.lbl}</option>)}
                      </select></div>
                    <div><label style={s.lbl}>Fermentation alcoolique</label>
                      <select style={s.sel} value={anaForm.statutFa} onChange={e=>setAnaForm(f=>({...f,statutFa:e.target.value}))}>
                        <option value="">— d'après les sucres —</option>
                        {Object.entries(STATUTS_FA).map(([k,m])=><option key={k} value={k}>{m.lbl}</option>)}
                      </select></div>
                  </div>
                  <div style={{marginTop:"10px"}}><label style={s.lbl}>Commentaire</label><input style={s.inp} value={anaForm.commentaire} onChange={e=>setAnaForm(f=>({...f,commentaire:e.target.value}))}/></div>
                  <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",marginTop:"12px"}}>
                    <button type="button" style={s.ghost} onClick={()=>{setShowSaisieAna(false);setAnaForm(ANA_FORM_VIDE);}}>Annuler</button>
                    <button type="button" style={s.btn} onClick={enregistrerAnalyseManuelle}>Enregistrer</button>
                  </div>
                </div>
              )}

              {/* Aperçu d'un bulletin avant enregistrement */}
              {importAna&&(()=>{
                const imp = importAna;
                const maj = (key, ch) => setImportAna(x=>({...x, lignes:x.lignes.map(l=>l.key===key?{...l,...ch}:l)}));
                const nbSel = imp.lignes.filter(l=>l.inclure).length;
                const connu = (v) => String(v||"").startsWith("cuve_") || tonneaux.some(t=>cleFut(t.id)===cleFut(v));
                const inconnus = imp.lignes.filter(l=>l.inclure && !connu(l.futId)).length;
                const pseudo = imp.lignes.map(l=>({valeurs:l.e.valeurs, bruts:l.e.bruts, libelles:l.e.libelles, statutLabo:l.e.statutLabo, statutFaLabo:l.e.statutFa}));
                const keysImp = clesParams(pseudo);
                const ipI = (k) => infoParam(k, pseudo.find(a=>a.libelles?.[k]));
                const aMalo = pseudo.some(estAnaMalo), aFa = pseudo.some(estAnaFa);
                const types = [...new Set(imp.lignes.map(l=>l.e.type).filter(Boolean))].join(", ");
                const tdS = {padding:"5px 6px",borderTop:"0.5px solid #eee4d0",verticalAlign:"top"};
                return (
                  <div style={{position:"fixed",inset:0,background:"rgba(30,20,5,0.45)",zIndex:1000,display:"flex",alignItems:"flex-start",justifyContent:"center",padding:"24px 14px",overflow:"auto"}}>
                    <div style={{...s.card,maxWidth:"1250px",width:"100%"}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:"10px",flexWrap:"wrap"}}>
                        <div>
                          <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>Aperçu du bulletin d'analyses</div>
                          <div style={{fontSize:"11px",color:"#9a8870"}}>{imp.nomFichier} · {imp.lignes.length} échantillon(s) lus{types?` · type : ${types}`:""} · paramètres : {keysImp.map(k=>ipI(k).lbl).join(", ")||"aucun"}</div>
                        </div>
                        <button type="button" style={s.ghostSm} onClick={()=>setImportAna(null)}>Fermer</button>
                      </div>
                      <div style={{display:"flex",gap:"12px",flexWrap:"wrap",margin:"12px 0",alignItems:"flex-end"}}>
                        <div><label style={s.lbl}>Laboratoire</label><input style={{...s.inp,width:"200px"}} value={imp.labo} onChange={e=>setImportAna(x=>({...x,labo:e.target.value}))}/></div>
                        <div><label style={s.lbl}>N° de rapport</label><input style={{...s.inp,width:"120px"}} value={imp.rapport} onChange={e=>setImportAna(x=>({...x,rapport:e.target.value}))}/></div>
                        <div><label style={s.lbl}>Date du rapport</label><input type="date" style={{...s.inp,width:"160px"}} value={imp.date} onChange={e=>setImportAna(x=>({...x,date:e.target.value}))}/></div>
                        <div style={{fontSize:"12px",color:"#6a5838",paddingBottom:"9px"}}>→ campagne <b>{campagneAnneeDe(imp.date)}</b></div>
                      </div>
                      {imp.deja>0&&<div style={{background:"#fff4e0",border:"1px solid #e0c080",borderRadius:"6px",padding:"7px 10px",fontSize:"12px",color:"#7a5200",marginBottom:"8px"}}>Ce bulletin a déjà été importé : ses {imp.deja} analyse(s) seront remplacées.</div>}
                      {inconnus>0&&<div style={{background:"#fdeee6",border:"1px solid #e8b090",borderRadius:"6px",padding:"7px 10px",fontSize:"12px",color:"#a0520a",marginBottom:"8px"}}>{inconnus} numéro(s) de fût non reconnu(s), en orange : corrigez le numéro (liste des fûts proposée) ou décochez la ligne. Ils peuvent aussi être enregistrés tels quels.</div>}
                      <datalist id="ana-futs">{tonneaux.map(t=><option key={t.id} value={t.id}>{t.denomination||""}</option>)}{cuvesCuverie.map(c=><option key={c.id} value={"cuve_"+c.id}>{c.nom||""}</option>)}</datalist>
                      <div style={{maxHeight:"58vh",overflow:"auto",border:"0.5px solid #e0d4bc",borderRadius:"6px"}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                          <thead style={{position:"sticky",top:0,background:"#F0EDE8",zIndex:1}}><tr>
                            <th style={{padding:"6px"}}><input type="checkbox" checked={nbSel===imp.lignes.length} onChange={e=>setImportAna(x=>({...x,lignes:x.lignes.map(l=>({...l,inclure:e.target.checked}))}))}/></th>
                            {th("Réf. labo")}{th("Fût")}{th("Vin dans le fût")}
                            {keysImp.map(k=>th(ipI(k).court,{k:"i"+k,title:ipI(k).lbl+(ipI(k).u?` (${ipI(k).u})`:"")}))}
                            {aMalo&&th("Malo")}{aFa&&th("FA",{title:"Fermentation alcoolique"})}{th("Commentaire du labo")}
                          </tr></thead>
                          <tbody>
                            {imp.lignes.map((l,li)=>{
                              const ok = connu(l.futId); const t = tonneaux.find(x=>cleFut(x.id)===cleFut(l.futId));
                              const a = pseudo[li];
                              const selStatut = (champ, statuts, deduit) => (
                                <select value={l[champ]} onChange={e=>maj(l.key,{[champ]:e.target.value})} style={{...s.sel,padding:"3px 4px",fontSize:"11px",width:"118px",background:statuts[l[champ]]?.bg||"#F8F6F2"}}>
                                  <option value="">{deduit?`— (${deduit})`:"— non indiqué"}</option>
                                  {Object.entries(statuts).map(([k,m])=><option key={k} value={k}>{m.ic} {m.lbl}</option>)}
                                </select>
                              );
                              return (
                                <tr key={l.key} style={{opacity:l.inclure?1:0.45}}>
                                  <td style={{...tdS,textAlign:"center"}}><input type="checkbox" checked={l.inclure} onChange={e=>maj(l.key,{inclure:e.target.checked})}/></td>
                                  <td style={{...tdS,fontSize:"11px",color:"#6a5838",maxWidth:"170px"}}>{l.e.refVin}<div style={{fontSize:"9px",color:"#9a8870"}}>{l.e.produit}{l.e.echantillon?` · éch. ${l.e.echantillon}`:""}</div></td>
                                  <td style={tdS}><input list="ana-futs" value={l.futId} onChange={e=>maj(l.key,{futId:e.target.value})} style={{...s.inp,width:"92px",padding:"4px 6px",fontFamily:"monospace",fontWeight:700,background:ok?"#F8F6F2":"#fde3d0",borderColor:ok?"#c8b894":"#e8a070"}}/></td>
                                  <td style={{...tdS,fontSize:"11px",color:"#6a5838"}}>{t?(campagneAnalyse({futId:t.id,date:imp.date})?.nom||t.denomination||"-"):(String(l.futId).startsWith("cuve_")?nomContenantAna(l.futId):<span style={{color:"#a0520a"}}>fût inconnu</span>)}</td>
                                  {keysImp.map(k=><td key={k} style={{...tdS,fontFamily:"monospace",whiteSpace:"nowrap"}}>{fmtValAna(a,k)}</td>)}
                                  {aMalo&&<td style={tdS}>{estAnaMalo(a)?selStatut("statut", STATUTS_MALO, maloFinieParValeur(a)?"terminée d'après le malique":""):<span style={{color:"#c8baa0"}}>·</span>}</td>}
                                  {aFa&&<td style={tdS}>{estAnaFa(a)?selStatut("statutFa", STATUTS_FA, a.valeurs?.sucres!=null?(faFinieParValeur(a)?"terminée d'après les sucres":"en cours d'après les sucres"):""):<span style={{color:"#c8baa0"}}>·</span>}</td>}
                                  <td style={{...tdS,fontSize:"10px",color:"#7a6840",maxWidth:"260px"}} title={l.e.commentaires.join("\n")}>{l.e.commentaires.join(" — ").slice(0,140)}{l.e.commentaires.join(" — ").length>140?"…":""}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:"10px",flexWrap:"wrap",marginTop:"12px"}}>
                        <label style={{display:"flex",alignItems:"center",gap:"6px",fontSize:"12px",color:"#6a5838",cursor:"pointer"}}>
                          <input type="checkbox" checked={imp.joindrePdf} onChange={e=>setImportAna(x=>({...x,joindrePdf:e.target.checked}))}/>
                          Joindre le PDF du bulletin ({Math.round(imp.taille/1024)} Ko{imp.taille>730000?" : trop lourd, max ~700 Ko":""})
                        </label>
                        <div style={{display:"flex",gap:"8px"}}>
                          <button type="button" style={s.ghost} onClick={()=>setImportAna(null)}>Annuler</button>
                          <button type="button" style={{...s.btn,opacity:importAnaEnCours?0.6:1}} disabled={importAnaEnCours||!nbSel} onClick={appliquerImportAnalyses}>{importAnaEnCours?"Enregistrement…":`Enregistrer ${nbSel} analyse(s)`}</button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {listeC.length===0 ? (
                <div style={{...s.card,textAlign:"center",padding:"36px 20px",color:"#7a6840"}}>
                  <div style={{fontSize:"28px",marginBottom:"6px"}}>🧪</div>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"16px",color:"#2C3E50",marginBottom:"6px"}}>Aucune analyse pour la campagne {camp}</div>
                  <div style={{fontSize:"12px",lineHeight:1.6}}>Importez le bulletin PDF du laboratoire avec « ↑ Importer un bulletin (PDF) » :<br/>les numéros de fût, les valeurs et les commentaires sont lus automatiquement, avec un aperçu avant d'enregistrer.</div>
                </div>
              ) : (<>
                {/* Choix du suivi : s'adapte aux analyses faites dans la campagne */}
                <div style={{display:"flex",gap:"6px",flexWrap:"wrap",alignItems:"center",marginBottom:"10px"}}>
                  <span style={{fontSize:"11px",color:"#7a6840",marginRight:"2px"}}>Suivi :</span>
                  {dispos.map(m=>(
                    <button key={m} type="button" onClick={()=>choisirMode(m)} title={SUIVIS[m].titre}
                      style={{padding:"5px 12px",borderRadius:"14px",cursor:"pointer",fontSize:"12px",border:`1px solid ${mode===m?"#8B7355":"#d4c4a0"}`,background:mode===m?"#8B7355":"transparent",color:mode===m?"#fff":"#5a4a30",fontWeight:mode===m?600:400}}>
                      {SUIVIS[m].titre} <span style={{opacity:0.75,fontSize:"10px"}}>({new Set(listeC.filter(SUIVIS[m].estConcerne).map(a=>a.futId)).size})</span>
                    </button>
                  ))}
                  <select value={mode.startsWith("p:")?mode:""} onChange={e=>e.target.value&&choisirMode(e.target.value)}
                    style={{...s.sel,width:"auto",padding:"4px 8px",fontSize:"12px",borderRadius:"14px",background:mode.startsWith("p:")?"#8B7355":"#F8F6F2",color:mode.startsWith("p:")?"#fff":"#5a4a30"}}>
                    <option value="">Autre paramètre…</option>
                    {paramsC.map(k=><option key={k} value={`p:${k}`}>{infoP(k).lbl}</option>)}
                  </select>
                  {!anaMode&&<span style={{fontSize:"10px",color:"#9a8870"}}>choisi d'après le dernier bulletin{typeDernier?` (« ${typeDernier} »)`:""}</span>}
                </div>

                {/* Résumé : d'après la dernière analyse de chaque fût pour ce suivi */}
                <div style={{display:"flex",gap:"8px",flexWrap:"wrap",marginBottom:"12px",alignItems:"stretch"}}>
                  {chip("", "Fûts suivis", lignes.length, {c:"#2C3E50",bg:"#F0EDE8",ic:""})}
                  {avecClasses ? (<>
                    {Object.entries(S.classes).map(([k,m])=>compte(k)>0?chip(k, m.lbl, compte(k), m):null)}
                    {compte("inconnu")>0&&chip("inconnu","Non indiqué",compte("inconnu"),{c:"#9a8870",bg:"#f5f2ec",ic:"·"})}
                  </>) : valsS.length>0 && (<>
                    {[["Minimum",Math.min(...valsS)],["Moyenne",valsS.reduce((x,y)=>x+y,0)/valsS.length],["Maximum",Math.max(...valsS)]].map(([l,v])=>(
                      <div key={l} style={{background:"#F8F6F2",color:"#2C3E50",borderRadius:"8px",padding:"6px 14px",minWidth:"86px"}}>
                        <div style={{fontSize:"20px",fontWeight:700,fontFamily:"monospace",lineHeight:1.1}}>{fmtValAna({valeurs:{[S.k]:v}},S.k)}</div>
                        <div style={{fontSize:"11px"}}>{l}{ipS.u?` (${ipS.u})`:""}</div>
                      </div>
                    ))}
                  </>)}
                  {nbAlertes>0&&chip("alertes", "alerte(s) / à ré-analyser", nbAlertes, {c:"#b03a2e",bg:"#fbe9e7",ic:"⚠"}, anaAlertesSeul, ()=>{ setAnaAlertesSeul(v=>!v); setAnaFiltreStatut(""); })}
                  <div style={{fontSize:"10px",color:"#9a8870",alignSelf:"flex-end",marginLeft:"4px"}}>{S.titre} · d'après la dernière analyse de chaque fût</div>
                </div>

                {bulletins.length>0&&(
                  <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginBottom:"12px",alignItems:"center"}}>
                    <span style={{fontSize:"11px",color:"#7a6840"}}>Bulletins :</span>
                    {bulletins.map(p=>(
                      <span key={p.id} style={{display:"inline-flex",alignItems:"center",gap:"4px",border:"0.5px solid #d4c4a0",borderRadius:"5px",padding:"2px 4px 2px 8px",fontSize:"11px",background:"#fffdf7"}}>
                        <button type="button" onClick={()=>openPdf(p)} style={{background:"none",border:"none",cursor:"pointer",color:"#185FA5",fontSize:"11px",padding:0}} title="Ouvrir le PDF">📄 {p.fournisseur?`${p.fournisseur} `:""}n°{p.rapport||"?"} du {fmt(p.dateFacture)}{p.typeAnalyse?` · ${p.typeAnalyse}`:""}</button>
                        <span style={{color:"#9a8870"}}>({analyses.filter(a=>a.pdfId===p.id).length})</span>
                        <button type="button" onClick={()=>supprimerBulletin(p)} title="Supprimer ce bulletin et ses analyses" style={{background:"none",border:"none",cursor:"pointer",color:"#b05050",fontSize:"13px",padding:"0 2px"}}>×</button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Filtres */}
                <div style={{display:"flex",gap:"10px",flexWrap:"wrap",alignItems:"center",marginBottom:"10px"}}>
                  <div style={{display:"flex",border:"1px solid #c8b894",borderRadius:"6px",overflow:"hidden"}}>
                    {[["suivi",`Suivi : ${S.lbl}`],["liste","Toutes les analyses"]].map(([k,l])=>(
                      <button key={k} type="button" onClick={()=>setAnaOnglet(k)} style={{border:"none",padding:"6px 12px",fontSize:"12px",cursor:"pointer",background:anaOnglet===k?"#8B7355":"transparent",color:anaOnglet===k?"#fff":"#5a4a30"}}>{l}</button>
                    ))}
                  </div>
                  <select style={{...s.sel,width:"auto",padding:"6px 10px",...(dateSel?{borderColor:"#b8860b",background:"#fbf3df",fontWeight:600}:{})}} value={dateSel} onChange={e=>setAnaDate(e.target.value)} title="Afficher les analyses d'une date">
                    <option value="">Toutes les dates d'analyse</option>
                    {datesCamp.map(d=>{ const n=listeC.filter(a=>String(a.date).slice(0,10)===d); const bl=[...new Set(n.map(a=>a.type).filter(Boolean))].join(", "); return <option key={d} value={d}>{fmt(d)} — {n.length} analyse(s){bl?` · ${bl}`:""}</option>; })}
                  </select>
                  <input style={{...s.inp,width:"220px",padding:"6px 10px"}} placeholder="Rechercher un fût, un vin…" value={anaRecherche} onChange={e=>setAnaRecherche(e.target.value)}/>
                  <select style={{...s.sel,width:"auto",padding:"6px 10px"}} value={tri} onChange={e=>setAnaTri(e.target.value)}>
                    <option value="fut">Trier par n° de fût</option>
                    {avecClasses&&<option value="statut">Trier par statut</option>}
                    <option value="valeur">Trier par {ipS.lbl.toLowerCase()} (la plus haute d'abord)</option>
                    {S.k!=="av"&&<option value="av">Trier par acidité volatile (la plus haute d'abord)</option>}
                  </select>
                  <label style={{display:"flex",alignItems:"center",gap:"5px",fontSize:"11px",color:"#7a6840",cursor:"pointer"}}>
                    <input type="checkbox" checked={anaPleins} onChange={e=>setAnaPleins(e.target.checked)}/> fûts pleins seulement
                  </label>
                  <span style={{marginLeft:"auto",fontSize:"11px",color:"#9a8870"}}>{visibles.length} / {lignes.length} affiché(s)</span>
                </div>

                {anaOnglet==="suivi" ? (<>
                  <div style={{overflow:"auto",maxHeight:"68vh",border:"0.5px solid #e0d4bc",borderRadius:"8px",background:"#fffdf7"}}>
                    <table style={{borderCollapse:"collapse",fontSize:"12px",width:"100%"}}>
                      <thead style={{position:"sticky",top:0,background:"#F0EDE8",zIndex:1}}>
                        <tr>
                          {th("Fût")}{th("Vin")}{avecClasses&&th(S.lbl,{k:"statut"})}
                          {dates.map(d=>th(<span>{mode==="so2"&&aSo2l?"SO₂ L / T":ipS.court}<br/><span style={{fontFamily:"monospace",letterSpacing:0}}>{fmt(d).slice(0,5)}</span></span>,{k:"d"+d,style:{textAlign:"center"},title:`${ipS.lbl}${ipS.u?` (${ipS.u})`:""} — analyse du ${fmt(d)}`}))}
                          {th("Évolution")}
                          {colsDer.map(k=>th(infoP(k).court,{k:"c"+k,title:`${infoP(k).lbl}${infoP(k).u?` (${infoP(k).u})`:""} — dernière analyse`}))}
                          {th("À surveiller")}
                        </tr>
                      </thead>
                      <tbody>
                        {visibles.map(l=>{
                          const parDate = {}; l.as.forEach(a=>{ parDate[String(a.date).slice(0,10)] = a; });
                          return (
                            <tr key={l.futId} onClick={()=>ouvrirFut(l.futId)} style={{cursor:"pointer",borderTop:"0.5px solid #eee4d0"}} title="Voir toutes les analyses de ce fût">
                              <td style={{padding:"6px 8px",fontFamily:"monospace",fontWeight:700,color:"#8B7355",whiteSpace:"nowrap"}}>
                                {nomContenantAna(l.futId)}
                                {l.t&&futEstVide(l.t)&&<span style={{fontSize:"9px",color:"#9a4a4a",marginLeft:"4px",fontWeight:400}}>vide</span>}
                                {!l.t&&!String(l.futId).startsWith("cuve_")&&<span title="Ce numéro ne correspond à aucun fût enregistré" style={{fontSize:"9px",color:"#a0520a",marginLeft:"4px",fontWeight:400}}>fût inconnu</span>}
                              </td>
                              <td style={{padding:"6px 8px",fontSize:"11px",color:"#2C3E50",maxWidth:"200px"}}>{l.vin||"-"}{l.der.designation&&l.der.designation!==l.vin&&<div style={{fontSize:"9px",color:"#9a8870"}}>réf. labo : {l.der.designation}</div>}</td>
                              {avecClasses&&<td style={{padding:"6px 8px"}}><BadgeMalo st={l.st} statuts={S.classes} title={S.source(l.der)}/></td>}
                              {dates.map(d=>{
                                const a = parDate[d];
                                if(!a) return <td key={d} style={{textAlign:"center",color:"#d4c4a0"}}>·</td>;
                                const i = l.as.indexOf(a), v = a.valeurs?.[S.k], pv = i>0 ? l.as[i-1].valeurs?.[S.k] : null;
                                const ec = S.k==="densite" ? 0.0005 : S.k==="so2l"||S.k==="so2t" ? 1 : 0.05;
                                const fl = v!=null && pv!=null ? (v<pv-ec?"↘":v>pv+ec?"↗":"→") : "";
                                const m = avecClasses ? S.classes[S.classe(a)] : null;
                                return <td key={d} title={`${fmt(a.date)} : ${ipS.lbl} ${valSuivie(a)}${m?` — ${m.lbl}`:""}`} style={{textAlign:"center",fontFamily:"monospace",background:m?.bg||"transparent",color:m?.c||"#2C3E50",whiteSpace:"nowrap",padding:"6px 6px"}}>{valSuivie(a)}<span style={{fontSize:"10px",marginLeft:"2px"}}>{fl}</span></td>;
                              })}
                              <td style={{padding:"2px 6px"}}><CourbeMalique liste={l.as} k={S.k} w={90} h={26}/></td>
                              {colsDer.map(k=>{ const al=l.al.some(x=>x.k===k); return <td key={k} style={{padding:"6px 8px",fontFamily:"monospace",textAlign:"right",color:al?"#b03a2e":"#4a3c24",fontWeight:al?700:400,background:al?"#fbe9e7":"transparent"}}>{fmtValAna(l.der,k)}</td>; })}
                              <td style={{padding:"6px 8px",fontSize:"10px",color:"#b03a2e",maxWidth:"230px"}}>
                                {l.al.filter(x=>x.k==="labo" || exclus.includes(x.k) || !colsDer.includes(x.k)).map((x,j)=><div key={j}>{x.txt}</div>)}
                                {l.re&&<div style={{color:l.re<=auj?"#b03a2e":"#7a6840"}}>🔁 à ré-analyser {l.re<=auj?"depuis le":"le"} {fmt(l.re)}</div>}
                              </td>
                            </tr>
                          );
                        })}
                        {visibles.length===0&&<tr><td colSpan={5+dates.length+colsDer.length} style={{padding:"16px",textAlign:"center",color:"#9a8870"}}>Aucun fût avec ces critères.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                  <div style={{fontSize:"10px",color:"#9a8870",marginTop:"6px",lineHeight:1.5}}>
                    {ipS.lbl}{ipS.u?` (${ipS.u})`:""} à chaque analyse (↘ baisse depuis l'analyse précédente), puis les autres valeurs de la dernière analyse. Valeurs en rouge : au-delà des seuils d'alerte (volatile ≥ {seuilsAna.avMax}, SO₂ total ≥ {seuilsAna.so2tMax}, pH &lt; {seuilsAna.phMin}). Cliquez sur un fût pour voir tout son historique d'analyses.
                  </div>
                </>) : (
                  <div style={{overflow:"auto",maxHeight:"68vh",border:"0.5px solid #e0d4bc",borderRadius:"8px",background:"#fffdf7"}}>
                    <table style={{borderCollapse:"collapse",fontSize:"12px",width:"100%"}}>
                      <thead style={{position:"sticky",top:0,background:"#F0EDE8",zIndex:1}}><tr>
                        {th("Date")}{th("Fût")}{th("Vin")}{th("Labo / type")}
                        {paramsC.map(k=>th(infoP(k).court,{k:"l"+k,title:infoP(k).lbl+(infoP(k).u?` (${infoP(k).u})`:"")}))}
                        {aMaloC&&th("Malo")}{aFaC&&th("FA",{title:"Fermentation alcoolique"})}{th("Commentaire")}{th("",{k:"act"})}
                      </tr></thead>
                      <tbody>
                        {[...listeC].filter(filtreListe).sort((a,b)=>String(b.date).localeCompare(String(a.date)) || numFutTri(a.futId)-numFutTri(b.futId)).map(a=>{
                          const al = alertesAnalyse(a); const pdf = a.pdfId && pdfDocs.find(p=>p.id===a.pdfId);
                          const selSt = (quoi, statuts, st, src) => (
                            <select value={st||""} title={src} onChange={e=>changerStatutAnalyse(a, e.target.value, quoi)} style={{...s.sel,padding:"3px 4px",fontSize:"11px",width:"122px",background:statuts[st]?.bg||"#F8F6F2"}}>
                              <option value="">— non indiqué</option>
                              {Object.entries(statuts).map(([k,m])=><option key={k} value={k}>{m.ic} {m.lbl}</option>)}
                            </select>
                          );
                          return (
                            <tr key={a.id} style={{borderTop:"0.5px solid #eee4d0",verticalAlign:"top"}}>
                              <td style={{padding:"5px 8px",whiteSpace:"nowrap"}}>{fmt(a.date)}</td>
                              <td style={{padding:"5px 8px",fontFamily:"monospace",fontWeight:700,color:"#8B7355",cursor:"pointer"}} onClick={()=>ouvrirFut(a.futId)}>{nomContenantAna(a.futId)}</td>
                              <td style={{padding:"5px 8px",fontSize:"11px",maxWidth:"180px"}}>{campagneAnalyse(a)?.identifie?campagneAnalyse(a).nom:(a.designation||campagneAnalyse(a)?.nom||"-")}</td>
                              <td style={{padding:"5px 8px",fontSize:"11px",color:"#7a6840",whiteSpace:"nowrap"}}>{a.labo||"-"}{a.rapport?` n°${a.rapport}`:""}{a.type?<div style={{fontSize:"9px",color:"#9a8870"}}>{a.type}</div>:null}</td>
                              {paramsC.map(k=>{ const x=al.some(z=>z.k===k); return <td key={k} style={{padding:"5px 8px",fontFamily:"monospace",textAlign:"right",color:x?"#b03a2e":"#4a3c24",fontWeight:x?700:400}}>{fmtValAna(a,k)}</td>; })}
                              {aMaloC&&<td style={{padding:"5px 8px"}}>{estAnaMalo(a)?selSt("malo", STATUTS_MALO, statutMaloDe(a), sourceStatutMalo(a)):<span style={{color:"#c8baa0"}}>·</span>}</td>}
                              {aFaC&&<td style={{padding:"5px 8px"}}>{estAnaFa(a)?selSt("fa", STATUTS_FA, statutFaDe(a), sourceStatutFa(a)):<span style={{color:"#c8baa0"}}>·</span>}</td>}
                              <td style={{padding:"5px 8px",fontSize:"10px",color:"#7a6840",maxWidth:"260px"}} title={(a.commentaires||[]).join("\n")}>{(a.commentaires||[]).join(" — ").slice(0,120)}{(a.commentaires||[]).join(" — ").length>120?"…":""}</td>
                              <td style={{padding:"5px 8px",whiteSpace:"nowrap"}}>
                                {pdf&&<button type="button" onClick={()=>openPdf(pdf)} title="Ouvrir le bulletin" style={{background:"none",border:"none",cursor:"pointer",fontSize:"13px"}}>📄</button>}
                                <button type="button" onClick={()=>supprimerAnalyse(a)} title="Supprimer cette analyse" style={{background:"none",border:"none",cursor:"pointer",color:"#b05050",fontSize:"13px"}}>🗑</button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>)}
            </div>
          );
        })()}

        {view==="degustations" && (
          <div style={{display:"grid",gridTemplateColumns:"1fr 280px",gap:"20px",alignItems:"start"}}>

            {/* Colonne principale */}
            <div>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"14px"}}>
                <div style={{fontSize:"13px",color:"#7a6840"}}>{degVisibles.length} notes · {[...new Set(degVisibles.map(d=>d.session))].length} sessions · {futsAvecNotes.length} fûts avec leur vin actuel dégusté</div>

                <div style={{display:"flex",gap:"8px",flexWrap:"wrap",justifyContent:"flex-end"}}>
                  <button style={s.ghost} onClick={()=>setShowImport(true)}>
                    <i className="ti ti-file-import" style={{marginRight:"4px"}}/>Importer (CSV)
                  </button>
                  <button style={{...s.ghost,...(showPalmares?{borderColor:"#b8860b",color:"#7a5200"}:{})}} onClick={()=>{setShowPalmares(v=>!v);setShowCompareDeg(false);setShowArchiveDeg(false);}}>
                    🏆 Palmarès des fûts
                  </button>
                  <button style={{...s.ghost,...(showCompareDeg?{borderColor:"#185FA5",color:"#185FA5"}:{})}} onClick={()=>{setShowCompareDeg(v=>!v);setShowArchiveDeg(false);setShowPalmares(false);}}>
                    <i className="ti ti-arrows-left-right" style={{marginRight:"4px"}}/>Comparer deux sessions
                  </button>
                  <button style={s.ghost} onClick={()=>{setBulkDateForm({session:"",date:new Date().toISOString().slice(0,10)});setShowBulkDateForm(true);}}>
                    <i className="ti ti-calendar" style={{marginRight:"4px"}}/>Corriger une date de session
                  </button>
                  <button style={s.btn} onClick={()=>{setDegForm({futId:"",session:"",date:new Date().toISOString().slice(0,10),lignes:degustateurs.filter(d=>d.actif).map(d=>({degustateur:d.nom,boise:"",longueur:"",noteG:"",commentaire:""}))});setShowDegForm(true);}}>
                    <i className="ti ti-plus" style={{marginRight:"4px"}}/>Nouvelle dégustation
                  </button>
                </div>
              </div>

              {/* Palmarès des fûts (toutes campagnes) */}
              {showPalmares&&(()=>{
                const cleCampPalm = (c) => String(c.mill || c.vendangeDeduite || "?");
                const campsDispo = [...new Set(tonneaux.flatMap(t=>campagnesDuFut(t.id).filter(c=>c.ng!=null).map(cleCampPalm)))].sort().reverse();
                const campsSel = palmCamps.filter(c=>campsDispo.includes(c));
                const retenue = (c) => c.ng!=null && (!campsSel.length || campsSel.includes(cleCampPalm(c)));
                const moyA = (v) => v.length ? v.reduce((a,b)=>a+b,0)/v.length : null;
                // Moyennes du fût sur les campagnes retenues (chaque vin compte pour 1)
                const notePalm = (t) => { const cs = campagnesDuFut(t.id).filter(retenue); if(!cs.length) return null;
                  return {moy:moyA(cs.map(c=>c.ng)), boise:moyA(cs.map(c=>c.nb).filter(x=>x!=null)), longueur:moyA(cs.map(c=>c.nl).filter(x=>x!=null)), nbCampagnes:cs.length, camps:cs}; };
                const nomTonnPalm = (t) => t.tonnelier ? normTonnelier(t.tonnelier).replace(/^./,c=>c.toUpperCase()).replace(/ (\w)/g,(m,c)=>" "+c.toUpperCase()) : "(non renseigné)";
                const lignesBase = tonneaux.map(t=>({t, nm:notePalm(t)}))
                  .filter(x=>x.nm && x.nm.nbCampagnes>=palmMinCamp && (!palmPleins || !futEstVide(x.t)));
                const tonnDispo = [...new Set(lignesBase.map(x=>nomTonnPalm(x.t)))].sort((a,b)=>a.localeCompare(b,"fr"));
                const lignes = lignesBase.filter(x=>!palmTonnelier || nomTonnPalm(x.t)===palmTonnelier);
                const togglePalmCamp = (c) => setPalmCamps(prev=>{ const p=prev.filter(x=>campsDispo.includes(x)); return p.includes(c)?p.filter(x=>x!==c):[...p,c]; });
                const val = (x) => palmTri==="boise" ? x.nm.boise : palmTri==="longueur" ? x.nm.longueur : x.nm.moy;
                const tri = [...lignes].filter(x=>val(x)!=null).sort((a,b)=> palmOrdre==="desc" ? val(b)-val(a) : val(a)-val(b));
                const f2 = (v)=>v!=null?v.toFixed(2):"-";
                const lblTri = {moy:"Note G", boise:"Boisé", longueur:"Longueur"}[palmTri];
                // Par tonnelier : moyenne des moyennes de ses fûts
                const parTonn = {};
                lignesBase.forEach(x=>{ (parTonn[nomTonnPalm(x.t)] ||= []).push(x); });
                const moyL = (arr,f)=>{ const v=arr.map(f).filter(x=>x!=null); return v.length?v.reduce((a,b)=>a+b,0)/v.length:null; };
                const tonn = Object.entries(parTonn).map(([k,arr])=>({k, n:arr.length, g:moyL(arr,x=>x.nm.moy), b:moyL(arr,x=>x.nm.boise), l:moyL(arr,x=>x.nm.longueur)}))
                  .filter(x=>(palmTri==="boise"?x.b:palmTri==="longueur"?x.l:x.g)!=null)
                  .sort((a,b)=>{ const va=palmTri==="boise"?a.b:palmTri==="longueur"?a.l:a.g, vb=palmTri==="boise"?b.b:palmTri==="longueur"?b.l:b.g; return palmOrdre==="desc"?vb-va:va-vb; });
                const medaille = (i)=> i===0?"🥇":i===1?"🥈":i===2?"🥉":`${i+1}`;
                const th = (h)=><th key={h} style={{textAlign:"left",padding:"7px 9px",fontSize:"10px",letterSpacing:"0.06em",textTransform:"uppercase",color:"#8a7248",fontWeight:600,whiteSpace:"nowrap"}}>{h}</th>;
                const cellNote = (v,actif,coul)=><td style={{padding:"7px 9px",fontFamily:"monospace",fontWeight:actif?700:400,color:coul||(actif?"#1a1205":"#6a5838"),background:actif?"#fbf3df":"transparent"}}>{f2(v)}</td>;
                return (
                  <div style={{...s.card,marginBottom:"14px",borderLeft:"3px solid #b8860b"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:"8px",marginBottom:"8px"}}>
                      <div>
                        <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50"}}>🏆 Palmarès des fûts — {campsSel.length ? (campsSel.length===1?`campagne ${campsSel[0]}`:`campagnes ${[...campsSel].sort().join(", ")}`) : "toutes campagnes"}{palmTonnelier?` · ${palmTonnelier}`:""}</div>
                        <div style={{fontSize:"11px",color:"#9a8870"}}>Moyenne des moyennes de chaque campagne (chaque vin compte pour 1). Mis à jour à chaque dégustation.</div>
                      </div>
                      <button type="button" style={s.ghostSm} onClick={()=>telechargerCSV("palmares_futs.csv",[["rang","fut","tonnelier","annee_fut","grain","chauffe","note_g","boise","longueur","nb_campagnes","statut"],
                        ...tri.map((x,i)=>[i+1,x.t.id,x.t.tonnelier||"",x.t.anneeFut||"",x.t.grain||"",x.t.chauffe||"",f2(x.nm.moy).replace(".",","),f2(x.nm.boise).replace(".",","),f2(x.nm.longueur).replace(".",","),x.nm.nbCampagnes,futEstVide(x.t)?"vide":"plein"])])}>Exporter (CSV)</button>
                    </div>
                    <div style={{display:"flex",gap:"10px",alignItems:"flex-end",flexWrap:"wrap",marginBottom:"12px"}}>
                      <div><div style={s.lbl}>Classer par</div>
                        <div style={{display:"flex",gap:"4px"}}>
                          {[["moy","Note G"],["boise","Boisé"],["longueur","Longueur"]].map(([k,l])=>(
                            <button key={k} type="button" onClick={()=>setPalmTri(k)} style={{padding:"5px 12px",borderRadius:"5px",cursor:"pointer",fontSize:"12px",border:`1px solid ${palmTri===k?"#b8860b":"#d4c4a0"}`,background:palmTri===k?"#f5e8cc":"transparent",color:palmTri===k?"#7a5200":"#7a6840",fontWeight:palmTri===k?600:400}}>{l}</button>
                          ))}
                        </div></div>
                      <div><div style={s.lbl}>Ordre</div>
                        <select style={s.sel} value={palmOrdre} onChange={e=>setPalmOrdre(e.target.value)}>
                          <option value="desc">Du plus haut au plus bas</option>
                          <option value="asc">Du plus bas au plus haut</option>
                        </select></div>
                      <div><div style={s.lbl}>Tonnelier</div>
                        <select style={s.sel} value={palmTonnelier} onChange={e=>setPalmTonnelier(e.target.value)}>
                          <option value="">Tous les tonneliers</option>
                          {tonnDispo.map(tn=><option key={tn} value={tn}>{tn}</option>)}
                        </select></div>
                      <div><div style={s.lbl}>Campagnes notées (minimum)</div>
                        <select style={s.sel} value={palmMinCamp} onChange={e=>setPalmMinCamp(parseInt(e.target.value))}>
                          {[1,2,3].map(n=><option key={n} value={n}>{n} ou plus</option>)}
                        </select></div>
                      <label style={{display:"flex",alignItems:"center",gap:"5px",fontSize:"11px",color:"#7a6840",paddingBottom:"8px",cursor:"pointer"}}>
                        <input type="checkbox" checked={palmPleins} onChange={e=>setPalmPleins(e.target.checked)}/> fûts pleins seulement
                      </label>
                      <span style={{marginLeft:"auto",fontSize:"11px",color:"#9a8870",paddingBottom:"8px"}}>{tri.length} fût(s) classé(s)</span>
                    </div>

                    {/* Choix des campagnes */}
                    <div style={{display:"flex",gap:"6px",alignItems:"center",flexWrap:"wrap",margin:"-4px 0 12px"}}>
                      <span style={{...s.lbl,marginBottom:0,marginRight:"4px"}}>Campagnes</span>
                      <button type="button" onClick={()=>setPalmCamps([])} style={{padding:"4px 11px",borderRadius:"14px",cursor:"pointer",fontSize:"12px",border:`1px solid ${!campsSel.length?"#b8860b":"#d4c4a0"}`,background:!campsSel.length?"#f5e8cc":"transparent",color:!campsSel.length?"#7a5200":"#7a6840",fontWeight:!campsSel.length?600:400}}>Toutes</button>
                      {campsDispo.map(c=>{ const on=campsSel.includes(c); return (
                        <button key={c} type="button" onClick={()=>togglePalmCamp(c)} style={{padding:"4px 11px",borderRadius:"14px",cursor:"pointer",fontSize:"12px",border:`1px solid ${on?"#b8860b":"#d4c4a0"}`,background:on?"#f5e8cc":"transparent",color:on?"#7a5200":"#7a6840",fontWeight:on?600:400}}>{on?"✓ ":""}{c==="?"?"Inconnue":c}</button>
                      ); })}
                      <span style={{fontSize:"10px",color:"#9a8870"}}>{campsSel.length?"cliquez pour ajouter ou retirer une campagne":"cliquez sur une ou plusieurs campagnes pour les comparer"}</span>
                    </div>

                    {/* Podium */}
                    {tri.length>0&&<div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(170px,1fr))",gap:"10px",marginBottom:"14px"}}>
                      {tri.slice(0,3).map((x,i)=>(
                        <div key={x.t.id} onClick={()=>{setSelectedFut(x.t.id);setView("fiche");setFicheTab("degustations");}}
                          style={{cursor:"pointer",background:i===0?"#fbf3df":"#F8F6F2",border:`1px solid ${i===0?"#e0c050":"#e0d4bc"}`,borderRadius:"8px",padding:"10px 12px"}}>
                          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                            <span style={{fontSize:"20px"}}>{medaille(i)}</span>
                            <span style={{fontSize:"22px",fontWeight:700,fontFamily:"monospace",color:palmTri==="moy"?couleurNote(val(x)):"#2C3E50"}}>{f2(val(x))}</span>
                          </div>
                          <div style={{fontWeight:700,color:"#8B7355",fontFamily:"monospace",fontSize:"14px"}}>{x.t.id}</div>
                          <div style={{fontSize:"11px",color:"#6a5838"}}>{[x.t.tonnelier?nomTonnPalm(x.t):"", x.t.anneeFut, x.t.grain, x.t.chauffe].filter(Boolean).join(" · ")||"critères non renseignés"}</div>
                          <div style={{fontSize:"10px",color:"#9a8870",marginTop:"3px"}}>G {f2(x.nm.moy)} · B {f2(x.nm.boise)} · L {f2(x.nm.longueur)} · {x.nm.nbCampagnes} campagne(s)</div>
                        </div>
                      ))}
                    </div>}

                    <div style={{maxHeight:"420px",overflow:"auto",border:"0.5px solid #e0d4bc",borderRadius:"6px"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead style={{position:"sticky",top:0,background:"#F0EDE8"}}><tr>
                          {["Rang","N° Fût","Tonnelier","Année","Grain","Chauffe"].map(th)}
                          {["Note G","Boisé","Longueur"].map(h=>th(h+(h===lblTri?" ▾":"")))}
                          {["Campagnes"].map(th)}
                        </tr></thead>
                        <tbody>
                          {tri.map((x,i)=>(
                            <tr key={x.t.id} style={{borderTop:"0.5px solid #eee4d0",cursor:"pointer",opacity:futEstVide(x.t)?0.75:1}} onClick={()=>{setSelectedFut(x.t.id);setView("fiche");setFicheTab("degustations");}}>
                              <td style={{padding:"7px 9px",textAlign:"center"}}>{medaille(i)}</td>
                              <td style={{padding:"7px 9px",color:"#8B7355",fontWeight:700,fontFamily:"monospace"}}>{x.t.id}{futEstVide(x.t)&&<span style={{fontSize:"9px",color:"#9a4a4a",marginLeft:"4px"}}>vide</span>}</td>
                              <td style={{padding:"7px 9px"}}>{x.t.tonnelier?nomTonnPalm(x.t):"-"}</td>
                              <td style={{padding:"7px 9px",color:"#6a5838"}}>{x.t.anneeFut||"-"}</td>
                              <td style={{padding:"7px 9px",color:"#6a5838"}}>{x.t.grain||"-"}</td>
                              <td style={{padding:"7px 9px",color:"#6a5838"}}>{x.t.chauffe||"-"}</td>
                              {cellNote(x.nm.moy, palmTri==="moy", couleurNote(x.nm.moy))}
                              {cellNote(x.nm.boise, palmTri==="boise")}
                              {cellNote(x.nm.longueur, palmTri==="longueur")}
                              <td style={{padding:"7px 9px",color:"#7a6840",whiteSpace:"nowrap"}}>
                                {x.nm.camps.map(c=><span key={c.cle} title={c.nom} style={{fontSize:"10px",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"0 4px",marginRight:"3px",fontFamily:"monospace"}}>{c.mill||c.vendangeDeduite||"?"} {c.ng.toFixed(1)}</span>)}
                              </td>
                            </tr>
                          ))}
                          {tri.length===0&&<tr><td colSpan={10} style={{padding:"16px",textAlign:"center",color:"#9a8870"}}>Aucun fût noté avec ces critères.</td></tr>}
                        </tbody>
                      </table>
                    </div>

                    {/* Par tonnelier */}
                    {tonn.length>0&&(<>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50",margin:"16px 0 6px"}}>Palmarès des tonneliers <span style={{fontSize:"11px",color:"#9a8870"}}>(moyenne de leurs fûts classés, par {lblTri})</span></div>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead><tr style={{background:"#F0EDE8"}}>{["Rang","Tonnelier","Fûts","Note G","Boisé","Longueur"].map(th)}</tr></thead>
                        <tbody>
                          {tonn.map((x,i)=>(
                            <tr key={x.k} onClick={()=>setPalmTonnelier(v=>v===x.k?"":x.k)} title="Afficher seulement les fûts de ce tonnelier" style={{borderTop:"0.5px solid #eee4d0",cursor:"pointer",background:palmTonnelier===x.k?"#fbf3df":"transparent"}}>
                              <td style={{padding:"6px 9px",textAlign:"center"}}>{medaille(i)}</td>
                              <td style={{padding:"6px 9px",fontWeight:600,color:"#2C3E50"}}>{x.k}</td>
                              <td style={{padding:"6px 9px",color:"#7a6840"}}>{x.n}</td>
                              {cellNote(x.g, palmTri==="moy", couleurNote(x.g))}
                              {cellNote(x.b, palmTri==="boise")}
                              {cellNote(x.l, palmTri==="longueur")}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </>)}
                  </div>
                );
              })()}

              {/* Comparaison de deux sessions */}
              {showCompareDeg&&(()=>{
                const sessionsTri = [...new Set(degustations.map(d=>d.session).filter(Boolean))]
                  .map(sn=>({sn, date:degustations.filter(d=>d.session===sn).map(d=>d.date||"").sort()[0]||"", n:degustations.filter(d=>d.session===sn).length}))
                  .sort((a,b)=>b.date.localeCompare(a.date));
                const cmp = comparaisonSessions;
                const f2 = (v)=>v!=null?v.toFixed(2):"-";
                const fleche = (dv)=> dv==null?"":dv>0.25?"▲":dv<-0.25?"▼":"=";
                const coulD = (dv)=> dv==null?"#9a8870":dv>0.25?"#1a7a40":dv<-0.25?"#cc2222":"#8B7355";
                return (
                  <div style={{...s.card,marginBottom:"14px",borderLeft:"3px solid #185FA5"}}>
                    <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50",marginBottom:"10px"}}>Comparer deux sessions de dégustation</div>
                    <div style={{display:"flex",gap:"10px",alignItems:"flex-end",flexWrap:"wrap",marginBottom:"10px"}}>
                      <div><div style={s.lbl}>Session A (avant)</div>
                        <select style={{...s.sel,minWidth:"200px"}} value={cmpSessA} onChange={e=>setCmpSessA(e.target.value)}>
                          <option value="">Choisir…</option>
                          {sessionsTri.map(x=><option key={x.sn} value={x.sn}>{x.sn} ({fmt(x.date)} · {x.n} notes)</option>)}
                        </select></div>
                      <div style={{paddingBottom:"8px",color:"#9a8870"}}>→</div>
                      <div><div style={s.lbl}>Session B (après)</div>
                        <select style={{...s.sel,minWidth:"200px"}} value={cmpSessB} onChange={e=>setCmpSessB(e.target.value)}>
                          <option value="">Choisir…</option>
                          {sessionsTri.map(x=><option key={x.sn} value={x.sn}>{x.sn} ({fmt(x.date)} · {x.n} notes)</option>)}
                        </select></div>
                      <div><div style={s.lbl}>Trier par</div>
                        <select style={s.sel} value={cmpTri} onChange={e=>setCmpTri(e.target.value)}>
                          <option value="delta">Évolution (plus forte hausse d'abord)</option>
                          <option value="noteB">Note de la session B</option>
                          <option value="fut">N° de fût</option>
                        </select></div>
                      <label style={{display:"flex",alignItems:"center",gap:"5px",fontSize:"11px",color:"#7a6840",paddingBottom:"8px",cursor:"pointer"}}>
                        <input type="checkbox" checked={cmpTousFuts} onChange={e=>setCmpTousFuts(e.target.checked)}/> inclure les vins dégustés dans une seule session
                      </label>
                    </div>
                    {!cmp ? <div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Choisissez les deux sessions à comparer.</div> : (<>
                      <div style={{display:"flex",gap:"10px",flexWrap:"wrap",marginBottom:"10px"}}>
                        {[["Vins dégustés aux 2 sessions",cmp.nbCommuns,"#2C3E50"],["Moyenne A",f2(cmp.moyA),"#6a5838"],["Moyenne B",f2(cmp.moyB),"#6a5838"],
                          ["En hausse ▲",cmp.hausse,"#1a7a40"],["Stables =",cmp.stable,"#8B7355"],["En baisse ▼",cmp.baisse,"#cc2222"]].map(([l,v,c])=>(
                          <div key={l} style={{background:"#F0EDE8",borderRadius:"6px",padding:"6px 12px"}}>
                            <div style={{fontSize:"9px",color:"#8a7248",textTransform:"uppercase",letterSpacing:"0.05em"}}>{l}</div>
                            <div style={{fontSize:"17px",fontWeight:700,color:c,fontFamily:"monospace"}}>{v}</div>
                          </div>
                        ))}
                        <button type="button" style={{...s.ghostSm,marginLeft:"auto",alignSelf:"center"}} onClick={()=>telechargerCSV(`comparaison_${cmpSessA}_${cmpSessB}.csv`.replace(/[^a-zA-Z0-9._-]+/g,"_"),
                          [["fut_id","vin","millesime","note_g_A","note_g_B","evolution","boise_A","boise_B","longueur_A","longueur_B","nb_notes_A","nb_notes_B"],
                           ...cmp.lignes.map(r=>[r.futId,r.vin,r.mill,f2(r.ngA),f2(r.ngB),r.delta!=null?r.delta.toFixed(2):"",f2(r.bA),f2(r.bB),f2(r.lA),f2(r.lB),r.A.length,r.B.length])])}>
                          Exporter (CSV)
                        </button>
                      </div>
                      <div style={{overflowX:"auto"}}>
                        <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                          <thead><tr style={{borderBottom:"2px solid #d4c4a0",background:"#F0EDE8"}}>
                            {["N° Fût","Vin","Note G A","Note G B","Évolution","Boisé A → B","Longueur A → B","Nb notes A / B"].map(h=>(
                              <th key={h} style={{textAlign:"left",padding:"7px 9px",fontSize:"10px",letterSpacing:"0.06em",textTransform:"uppercase",color:"#8a7248",fontWeight:600}}>{h}</th>))}
                          </tr></thead>
                          <tbody>
                            {cmp.lignes.map((r,i)=>(
                              <tr key={r.cle} style={{borderBottom:"1px solid #e8dcc6",background:i%2?"#F8F6F2":"transparent",cursor:"pointer"}} onClick={()=>{setSelectedFut(r.futId);setView("fiche");setFicheTab("degustations");}}>
                                <td style={{padding:"7px 9px",color:"#8B7355",fontWeight:700,fontFamily:"monospace"}}>{r.futId}</td>
                                <td style={{padding:"7px 9px",color:"#1a1205",maxWidth:"220px",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={r.vin}>{r.vin}{r.mill&&!r.vin.includes(r.mill)?` · ${r.mill}`:""}</td>
                                <td style={{padding:"7px 9px",fontFamily:"monospace"}}>{f2(r.ngA)}</td>
                                <td style={{padding:"7px 9px",fontFamily:"monospace",fontWeight:700}}>{f2(r.ngB)}</td>
                                <td style={{padding:"7px 9px",fontFamily:"monospace",fontWeight:700,color:coulD(r.delta)}}>{r.delta!=null?`${fleche(r.delta)} ${r.delta>0?"+":""}${r.delta.toFixed(2)}`:"-"}</td>
                                <td style={{padding:"7px 9px",fontFamily:"monospace",color:"#6a5838"}}>{f2(r.bA)} → {f2(r.bB)}</td>
                                <td style={{padding:"7px 9px",fontFamily:"monospace",color:"#6a5838"}}>{f2(r.lA)} → {f2(r.lB)}</td>
                                <td style={{padding:"7px 9px",color:"#7a6840"}}>{r.A.length} / {r.B.length}</td>
                              </tr>
                            ))}
                            {cmp.lignes.length===0&&<tr><td colSpan={8} style={{padding:"16px",textAlign:"center",color:"#9a8870"}}>Aucun vin dégusté lors des deux sessions{cmpSessA===cmpSessB?" (même session choisie deux fois)":""}.</td></tr>}
                          </tbody>
                        </table>
                      </div>
                      <div style={{fontSize:"10px",color:"#9a8870",marginTop:"6px"}}>Un même fût n'est comparé que s'il contenait le même vin aux deux sessions. Évolution : ▲ plus de +0,25 · ▼ moins de −0,25 · = stable.</div>
                    </>)}
                  </div>
                );
              })()}

              {/* Onglets campagne */}
              {(()=>{
                const allYearsG = anneesDeg;
                const allSessionsG = [...new Set(degVisibles.filter(d=>campagneDeDeg(d)===anneeDegEff).map(d=>d.session))].sort().reverse();
                return (
                  <div>
                    <div style={{display:"flex",gap:"0",marginBottom:"8px",borderBottom:"1px solid #d4c4a0",flexWrap:"wrap"}}>
                      {allYearsG.map(y=>(
                        <button key={y} onClick={()=>{setFilterDegAnnee(y);setFilterDegSessionG("");}} style={{padding:"6px 14px",border:"none",borderBottom:anneeDegEff===y?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:anneeDegEff===y?"#2C3E50":"#9a8870",fontWeight:anneeDegEff===y?500:400,fontSize:"13px",cursor:"pointer",fontFamily:"Georgia,serif"}}>
                          {y==="?"?"Campagne inconnue":`Campagne ${y}`} <span style={{fontSize:"10px",color:"#9a8870"}}>({degVisibles.filter(d=>campagneDeDeg(d)===y).length})</span>
                        </button>
                      ))}
                    </div>
                    {allSessionsG.length>0&&<div style={{display:"flex",gap:"0",marginBottom:"12px",borderBottom:"1px solid #ede5d4",flexWrap:"wrap"}}>
                      <button onClick={()=>setFilterDegSessionG("")} style={{padding:"4px 10px",border:"none",borderBottom:filterDegSessionG===""?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:filterDegSessionG===""?"#2C3E50":"#9a8870",fontSize:"11px",cursor:"pointer"}}>
                        Toutes les sessions
                      </button>
                      {allSessionsG.map(s=>(
                        <button key={s} onClick={()=>setFilterDegSessionG(s)} style={{padding:"4px 10px",border:"none",borderBottom:filterDegSessionG===s?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:filterDegSessionG===s?"#2C3E50":"#9a8870",fontSize:"11px",cursor:"pointer"}}>
                          {s} ({degVisibles.filter(d=>campagneDeDeg(d)===anneeDegEff&&d.session===s).length})
                        </button>
                      ))}
                    </div>}
                  </div>
                );
              })()}
              {/* Barre de filtres */}
              <div style={{display:"flex",gap:"8px",marginBottom:"14px",flexWrap:"wrap",alignItems:"center",padding:"10px 14px",background:"#F8F6F2",border:"1px solid #cfc0a0",borderRadius:"8px"}}>
                <i className="ti ti-filter" style={{fontSize:"14px",color:"#8B7355",flexShrink:0}}/>
                <input style={{...s.inp,maxWidth:"150px",padding:"5px 9px",fontSize:"12px"}}
                  placeholder="N° fût..." value={filterDegFut}
                  onChange={e=>setFilterDegFut(e.target.value)}/>
                <select style={{...s.sel,maxWidth:"190px",padding:"5px 9px",fontSize:"12px"}}
                  value={filterDegCuvee} onChange={e=>setFilterDegCuvee(e.target.value)}>
                  <option value="">Toutes les cuvées</option>
                  {[...new Set([...cuveeOptions, ...lignesDegustation.map(g=>g.cuvee)])].filter(Boolean).sort().map(c=><option key={c} value={c}>{c}</option>)}
                </select>
                <select style={{...s.sel,maxWidth:"170px",padding:"5px 9px",fontSize:"12px"}}
                  value={filterDegFabric} onChange={e=>setFilterDegFabric(e.target.value)}>
                  <option value="">Tous les fabricants</option>
                  {fabricOptions.map(f=><option key={f} value={f}>{f}</option>)}
                </select>
                <div style={{display:"flex",alignItems:"center",gap:"4px"}}>
                  <input type="number" style={{...s.inp,width:"70px",padding:"5px 9px",fontSize:"12px"}}
                    placeholder="Vol. min" value={filterDegVolMin} onChange={e=>setFilterDegVolMin(e.target.value)}/>
                  <span style={{fontSize:"11px",color:"#9a8870"}}>–</span>
                  <input type="number" style={{...s.inp,width:"70px",padding:"5px 9px",fontSize:"12px"}}
                    placeholder="Vol. max" value={filterDegVolMax} onChange={e=>setFilterDegVolMax(e.target.value)}/>
                  <span style={{fontSize:"11px",color:"#9a8870"}}>L</span>
                </div>
                <select style={{...s.sel,maxWidth:"150px",padding:"5px 9px",fontSize:"12px"}}
                  value={filterDegNote} onChange={e=>setFilterDegNote(e.target.value)}>
                  <option value="">Toutes les notes</option>
                  <option value="0-2">Moins de 2</option>
                  <option value="2-3">Entre 2 et 3</option>
                  <option value="3-4">Entre 3 et 4</option>
                  <option value="4-5">Entre 4 et 5</option>
                </select>
                {hasFilter && (
                  <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#e8888855",fontSize:"11px"}}
                    onClick={()=>{setFilterDegFut("");setFilterDegCuvee("");setFilterDegFabric("");setFilterDegVolMin("");setFilterDegVolMax("");setFilterDegNote("");}}>
                    <i className="ti ti-x" style={{marginRight:"3px"}}/>Réinitialiser
                  </button>
                )}
                <span style={{marginLeft:"auto",fontSize:"11px",color:"#8a7248"}}>{lignesDegustation.length} vin(s) dégusté(s) · {new Set(lignesDegustation.map(g=>g.t.id)).size} fût(s)</span>
              </div>

              <div style={s.card}>
                <div style={{overflowX:"auto"}}>
                  <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                    <thead>
                      <tr style={{borderBottom:"2px solid #d4c4a0",background:"#F0EDE8"}}>
                        {["N° Fût","Cuvée","Fabricant","Mill.","Volume","Moy. Note G","Moy. Boisé","Moy. Long.","Nb notes","Sessions"].map(h=>(
                          <th key={h} style={{textAlign:"left",padding:"8px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#8a7248",fontWeight:600}}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {lignesDegustation.map((g,i)=>{
                        const t=g.t, ng=g.ng, nb=g.nb, nl=g.nl;
                        return (
                          <tr key={g.cle}
                            style={{borderBottom:"1px solid #e8dcc6",cursor:"pointer",background:i%2===0?"transparent":"#F8F6F2",transition:"background 0.1s",opacity:g.actuel?1:0.85}}
                            onClick={()=>{setSelectedFut(t.id);setView("fiche");setFicheTab("degustations");}}>
                            <td style={{padding:"9px 10px",color:"#8B7355",fontWeight:700,fontFamily:"'IBM Plex Mono',monospace"}}>{t.id}</td>
                            <td style={{padding:"9px 10px",color:"#1a1205",fontWeight:500,maxWidth:"240px"}}>
                              <div style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}} title={g.cuvee}>{g.cuvee}</div>
                              {!g.actuel&&<div style={{fontSize:"10px",color:"#9a8870",fontWeight:400,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}} title={g.dest}>
                                {futEstVide(t)
                                  ? <span style={{background:"#f0e6e6",color:"#9a4a4a",borderRadius:"3px",padding:"0 5px",marginRight:"4px"}}>fût vide aujourd'hui</span>
                                  : <span style={{background:"#ede5d4",color:"#7a6840",borderRadius:"3px",padding:"0 5px",marginRight:"4px"}}>ancien vin du fût</span>}{g.dest}
                              </div>}
                            </td>
                            <td style={{padding:"9px 10px"}}>
                              {t.tonnelier
                                ? <span style={{background:"#fce8a8",color:"#2C3E50",border:"1px solid #e0c050",borderRadius:"3px",padding:"1px 7px",fontSize:"11px",fontWeight:600,whiteSpace:"nowrap"}}>{t.tonnelier}</span>
                                : <span style={{color:"#c0b090",fontSize:"11px"}}>-</span>
                              }
                            </td>
                            <td style={{padding:"9px 10px",color:"#6a5838",fontFamily:"'IBM Plex Mono',monospace"}}>{g.mill||"-"}</td>
                            <td style={{padding:"9px 10px",color:"#6a5838",fontFamily:"'IBM Plex Mono',monospace"}}>{t.volume||0} L</td>
                            <td style={{padding:"9px 10px"}}>
                              <div style={{display:"flex",alignItems:"center",gap:"6px"}}>
                                <div style={{width:"44px",height:"5px",background:"#e8dcc6",borderRadius:"3px",overflow:"hidden"}}>
                                  <div style={{width:`${((ng||0)/5)*100}%`,height:"100%",background:ng>=4?"#1a7a40":ng>=3?"#8B7355":"#cc6622",borderRadius:"3px"}}/>
                                </div>
                                <span style={{fontWeight:700,color:ng>=4?"#1a7a40":ng>=3?"#8B7355":"#8a7248",fontFamily:"'IBM Plex Mono',monospace",minWidth:"28px"}}>{ng?.toFixed(1)||"-"}</span>
                              </div>
                            </td>
                            <td style={{padding:"9px 10px",color:"#6a5838",fontFamily:"'IBM Plex Mono',monospace"}}>{nb?.toFixed(1)||"-"}</td>
                            <td style={{padding:"9px 10px",color:"#6a5838",fontFamily:"'IBM Plex Mono',monospace"}}>{nl?.toFixed(1)||"-"}</td>
                            <td style={{padding:"9px 10px",color:"#7a6840",textAlign:"center"}}>{g.notes.length}</td>
                            <td style={{padding:"9px 10px",color:"#8a7248",fontSize:"11px",maxWidth:"120px"}}>
                              <div style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{g.sessions.join(", ")}</div>
                            </td>
                          </tr>
                        );
                      })}
                      {lignesDegustation.length===0&&(
                        <tr><td colSpan={10} style={{padding:"24px 10px",color:"#8a7248",fontSize:"13px",textAlign:"center"}}>
                          {hasFilter?"Aucun vin ne correspond aux filtres.":"Aucune note pour cette période."}
                        </td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            {/* Colonne droite - gestion des dégustateurs */}
            <div style={s.card}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"14px"}}>
                <span style={{...s.lbl,marginBottom:0}}>Dégustateurs</span>
                {editingDeg && (
                  <div style={{display:"flex",gap:"6px"}}>
                    <button style={s.ghostSm} onClick={()=>setEditingDeg(false)}>Annuler</button>
                    <button style={s.btnSm} onClick={()=>{setDegustateurs(degDraft.filter(d=>d.nom.trim()));setEditingDeg(false);}}>
                      <i className="ti ti-check" style={{marginRight:"3px"}}/>Sauver
                    </button>
                  </div>
                )}
              </div>

              {!editingDeg ? (
                <div>
                  {degustateurs.map((d,i)=>(
                    <div key={i} style={{display:"flex",alignItems:"center",gap:"8px",padding:"7px 0",borderBottom:"1px solid #d0c4a0",opacity:d.actif?1:0.45}}>
                      <div style={{width:"26px",height:"26px",borderRadius:"50%",background:d.actif?"#b8860b22":"#2a2a2c",border:`1px solid ${d.actif?"#b8860b33":"#3a3a3c"}`,display:"flex",alignItems:"center",justifyContent:"center",fontSize:"11px",fontWeight:600,color:d.actif?"#8B7355":"#555",flexShrink:0}}>
                        {d.nom.charAt(0).toUpperCase()}
                      </div>
                      <span style={{fontSize:"13px",color:d.actif?"#e8e4d8":"#555",flex:1}}>{d.nom}</span>
                      <span style={{fontSize:"10px",color:"#8a7248",marginRight:"4px"}}>{degustations.filter(dg=>dg.degustateur===d.nom).length}</span>
                      <button title={d.actif?"Marquer absent":"Marquer présent"}
                        style={{...s.ghostSm,padding:"3px 7px",color:d.actif?"#555":"#c47800",borderColor:d.actif?"#2a2a2c":"#854F0B44",fontSize:"11px"}}
                        onClick={()=>toggleActif(i)}>
                        {d.actif
                          ? <><i className="ti ti-eye-off" style={{fontSize:"13px",verticalAlign:"middle"}}/></>
                          : <><i className="ti ti-eye" style={{fontSize:"13px",verticalAlign:"middle"}}/></>
                        }
                      </button>
                    </div>
                  ))}
                  <div style={{marginTop:"10px",padding:"8px",background:"#F8F6F2",borderRadius:"5px",fontSize:"11px",color:"#8a7248"}}>
                    {degustateurs.filter(d=>!d.actif).length===0
                      ? "Tous présents - les absents sont masqués du formulaire de saisie."
                      : `${degustateurs.filter(d=>!d.actif).length} absent(s) - masqué(s) du prochain formulaire.`
                    }
                  </div>
                  <button style={{...s.ghostSm,width:"100%",marginTop:"10px",textAlign:"center"}}
                    onClick={()=>{setDegDraft(degustateurs.map(d=>({...d})));setEditingDeg(true);}}>
                    <i className="ti ti-pencil" style={{marginRight:"3px"}}/>Renommer / Ajouter
                  </button>
                </div>
              ) : (
                <div>
                  <div style={{fontSize:"11px",color:"#7a6840",marginBottom:"10px"}}>Laissez vide pour supprimer. Les notes existantes sont conservées.</div>
                  {degDraft.map((d,i)=>(
                    <div key={i} style={{display:"flex",alignItems:"center",gap:"6px",marginBottom:"6px"}}>
                      <input style={{...s.inp,padding:"6px 8px",fontSize:"12px",flex:1}} value={d.nom}
                        onChange={e=>{const nd=[...degDraft];nd[i]={...nd[i],nom:e.target.value};setDegDraft(nd);}}
                        placeholder={`Dégustateur ${i+1}`}/>
                      <button style={{...s.ghostSm,padding:"5px 7px",color:"#cc2222",borderColor:"#A32D2D33",flexShrink:0}}
                        onClick={()=>setDegDraft(degDraft.filter((_,j)=>j!==i))}>
                        <i className="ti ti-x"/>
                      </button>
                    </div>
                  ))}
                  <button style={{...s.ghostSm,width:"100%",marginTop:"6px",textAlign:"center"}}
                    onClick={()=>setDegDraft([...degDraft,{nom:"",actif:true}])}>
                    <i className="ti ti-plus" style={{marginRight:"3px"}}/>Ajouter une ligne
                  </button>
                </div>
              )}
            </div>

          </div>
        )}

        {/* -- FICHE FÛT -- */}
        {view==="fiche" && selectedT && (
            <div>
              <button style={{...s.ghost,marginBottom:"16px"}} onClick={()=>setView("tonneaux")}>Retour Tonneaux</button>
              <div style={{display:"grid",gridTemplateColumns:"clamp(240px,30vw,300px) 1fr",gap:"20px"}}>
                {/* Colonne gauche */}
                <div>
                  <div style={s.card}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"start",marginBottom:"14px"}}>
                      <div>
                        <div style={{fontFamily:"'Playfair Display',serif",fontSize:"22px",color:"#8B7355"}}>{selectedT.id}</div>
                        <div style={{fontSize:"12px",color:"#6a5838",marginTop:"2px"}}>{selectedT.denomination}</div>
                        {selectedT.appellation && <div style={{marginTop:"6px",display:"inline-flex",alignItems:"center",gap:"5px",padding:"2px 8px",borderRadius:"3px",background:getApc(selectedT.appellation).bg,border:`1px solid ${getApc(selectedT.appellation).border}`,fontSize:"10px",color:getApc(selectedT.appellation).color,letterSpacing:"0.06em",textTransform:"uppercase"}}>
                            <span style={{width:"5px",height:"5px",borderRadius:"50%",background:getApc(selectedT.appellation).color}}/>
                            {getApc(selectedT.appellation).label}
                          </div>}
                      </div>
                      <span style={s.tag(selectedT.statut==="surveillance"?"#c47800":selectedT.statut==="vide"?"#cc2222":"#1a7a40")}>
                        {selectedT.statut==="surveillance"?"surveillance":selectedT.statut==="vide"?"vide":"actif"}
                      </span>
                    </div>
                    {(()=>{ const nm = noteMoyenneFut(selectedT.id); if(!nm) return null;
                      const camps = campagnesDuFut(selectedT.id).filter(c=>c.ng!=null);
                      return (
                        <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"10px 12px",marginBottom:"14px",cursor:"pointer"}} onClick={()=>setFicheTab("degustations")} title="Voir les vins et dégustations">
                          <div style={{fontSize:"10px",color:"#7a6840",textTransform:"uppercase",letterSpacing:"0.06em",marginBottom:"6px"}}>Moyennes du fût — toutes campagnes</div>
                          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:"6px",marginBottom:"6px"}}>
                            {[["Note G",nm.moy,"moy",true],["Boisé",nm.boise,"boise"],["Longueur",nm.longueur,"longueur"]].map(([lbl,v,k,main])=>{
                              const r = rangsPalmares[selectedT.id]?.[k];
                              return (
                                <div key={k} style={{background:"#fff",borderRadius:"6px",padding:"5px 6px",textAlign:"center",border:main?`1px solid ${couleurNote(v)}55`:"0.5px solid #e0d4bc"}}>
                                  <div style={{fontSize:"9px",color:"#8a7248",textTransform:"uppercase",letterSpacing:"0.05em"}}>{lbl}</div>
                                  <div style={{fontSize:main?"20px":"16px",fontWeight:700,fontFamily:"monospace",color:main?couleurNote(v):"#2C3E50"}}>{v!=null?v.toFixed(2):"-"}</div>
                                  {r&&<div style={{fontSize:"9px",color:r.rang<=3?"#7a5200":"#9a8870",fontWeight:r.rang<=3?700:400}} title="Place au palmarès des fûts">{r.rang===1?"🥇":r.rang===2?"🥈":r.rang===3?"🥉":""} {r.rang}{r.rang===1?"er":"e"} / {r.total}</div>}
                                </div>
                              );
                            })}
                          </div>
                          <div style={{fontSize:"10px",color:"#9a8870"}}>{nm.nbCampagnes} campagne(s) · {nm.nbNotes} note(s){nm.nbCampagnes>1?` · de ${nm.min.toFixed(1)} à ${nm.max.toFixed(1)}`:""}</div>
                          <div style={{display:"flex",gap:"4px",marginTop:"6px",flexWrap:"wrap"}}>
                            {camps.map(c=>(
                              <span key={c.cle} title={`${c.nom} — ${c.notes.length} note(s)`} style={{fontSize:"10px",background:"#fff",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"1px 6px",fontFamily:"monospace"}}>
                                {c.mill||c.vendangeDeduite||"?"} <b style={{color:couleurNote(c.ng)}}>{c.ng.toFixed(1)}</b>
                              </span>
                            ))}
                          </div>
                        </div>
                      ); })()}
                    <div style={{marginBottom:"14px"}}>
                      <div style={{display:"flex",justifyContent:"space-between",fontSize:"10px",color:"#7a6840",marginBottom:"5px"}}>
                        <span>Niveau</span><span style={{color:"#8B7355",fontWeight:600}}>{selectedT.contenuActuel}L / {selectedT.volume}L ({selectedP}%)</span>
                      </div>
                      <div style={{background:"#F8F6F2",borderRadius:"2px",height:"6px",overflow:"hidden"}}>
                        <div style={{width:`${selectedP}%`,height:"100%",background:selectedP<20?"#cc2222":"#8B7355",borderRadius:"2px"}}/>
                      </div>
                    </div>
                    {(parseFloat(selectedT.volumeRI)||0)>0&&(
                      <div style={{marginBottom:"14px",padding:"10px",background:"#f0f8ff",borderRadius:"6px",border:"0.5px solid #4a90d9"}}>
                        <div style={{fontSize:"11px",color:"#185FA5",fontWeight:500,marginBottom:"6px",textTransform:"uppercase",letterSpacing:"0.05em"}}>Repartition du volume</div>
                        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px"}}>
                          <div style={{textAlign:"center"}}>
                            <div style={{fontSize:"10px",color:"#9a8870",marginBottom:"2px"}}>AOC Tirable</div>
                            <div style={{fontSize:"16px",fontWeight:600,color:"#1a7a40"}}>{((selectedT.contenuActuel||0)-(parseFloat(selectedT.volumeRI)||0)).toFixed(1)} L</div>
                          </div>
                          <div style={{textAlign:"center"}}>
                            <div style={{fontSize:"10px",color:"#9a8870",marginBottom:"2px"}}>RI</div>
                            <div style={{fontSize:"16px",fontWeight:600,color:"#8B0000"}}>{parseFloat(selectedT.volumeRI).toFixed(1)} L</div>
                          </div>
                        </div>
                      </div>
                    )}
                    {[["Cépage (d'après le marc)",cepageDuFut(selectedT)||"-"],["N Marc",selectedT.statut==="vide"?"-":selectedT.marc||"-"],["Millesime vin",selectedT.statut==="vide"?"-":selectedT.millesime||"-"],["Certification",selectedT.statut==="vide"?"-":selectedT.certif==="BIO"?"🌿 BIO":selectedT.certif||"-"],["Tonnelier",selectedT.tonnelier||"-"],["Année du fût",selectedT.anneeFut||"-"],["Grain",selectedT.grain||"-"],["Chauffe",selectedT.chauffe||"-"],["Modèle",selectedT.modele||"-"],["Origine",selectedT.origine||"-"],["Capacite",`${selectedT.volume} L`]].map(([k,v])=>(
                      <div key={k} style={{display:"flex",justifyContent:"space-between",padding:"5px 0",borderBottom:"1px solid #d0c4a0",fontSize:"12px"}}>
                        <span style={{color:"#8a7248"}}>{k}</span><span style={{color:"#1a1205"}}>{v}</span>
                      </div>
                    ))}
                    {selectedT.statut!=="vide"&&avgNoteG(selectedT.id)!=null&&(
                      <div style={{marginTop:"14px",padding:"10px",background:"#F8F6F2",borderRadius:"6px"}}>
                        <div style={{fontSize:"10px",color:"#8a7248",letterSpacing:"0.08em",textTransform:"uppercase",marginBottom:"6px"}}>Note dégustation</div>
                        <div style={{display:"flex",gap:"16px"}}>
                          <div><div style={{fontSize:"18px",fontWeight:600,color:avgNoteG(selectedT.id)>=4?"#1a7a40":"#8B7355"}}>{avgNoteG(selectedT.id)?.toFixed(1)}<span style={{fontSize:"11px",color:"#8a7248"}}>/5</span></div><div style={{fontSize:"10px",color:"#8a7248"}}>Note globale</div></div>
                          {avgBoise(selectedT.id)&&<div><div style={{fontSize:"18px",fontWeight:600,color:"#5a4a30"}}>{avgBoise(selectedT.id)?.toFixed(1)}</div><div style={{fontSize:"10px",color:"#8a7248"}}>Boisé</div></div>}
                          {avgLong(selectedT.id)&&<div><div style={{fontSize:"18px",fontWeight:600,color:"#5a4a30"}}>{avgLong(selectedT.id)?.toFixed(1)}</div><div style={{fontSize:"10px",color:"#8a7248"}}>Longueur</div></div>}
                        </div>
                      </div>
                    )}
                    {selectedT.commentaire&&(
                        <div style={{margin:"8px 0 12px",padding:"9px 12px",background:"#F0EDE8",borderRadius:"6px",border:"1px solid #d4c4a0"}}>
                          <div style={{fontSize:"10px",letterSpacing:"0.08em",textTransform:"uppercase",color:"#9a8870",marginBottom:"4px",fontFamily:"monospace"}}>Notes</div>
                          <div style={{color:"#1a1205",fontSize:"12px",lineHeight:"1.6"}}>{selectedT.commentaire}</div>
                        </div>
                      )}
                    <div style={{display:"flex",gap:"6px",marginTop:"14px",flexWrap:"wrap"}}>
                      <button style={{...s.ghostSm,color:"#533AB7",borderColor:"#533AB744",width:"100%",textAlign:"center",marginBottom:"6px"}}
                        onClick={()=>{setCampFutId(selectedT.id);setCampForm({annee:new Date().getFullYear().toString(),denomination:selectedT.denomination,millesime:selectedT.millesime||"",notes:""});setShowCampForm(true);}}>
                        + Nouvelle campagne
                      </button>
                      <button style={s.btnSm} onClick={()=>{setMvtForm(f=>({...f,futDest:selectedT.id,type:"ouillage"}));setShowMvtForm(true);}}>Ouiller</button>
                      <button style={s.ghostSm} onClick={()=>{setMvtForm(f=>({...f,futSource:[selectedT.id],type:"soutirage"}));setShowMvtForm(true);}}>Soutirer</button>
                      <button style={s.ghostSm} onClick={()=>{setDegForm({futId:selectedT.id,session:"",date:new Date().toISOString().slice(0,10),lignes:degustateurs.filter(d=>d.actif).map(d=>({degustateur:d.nom,boise:"",longueur:"",noteG:"",commentaire:""}))});setShowDegForm(true);}}>+ Dégustation</button>
                    </div>
                    {selectedT.appellation&&selectedT.appellation.startsWith("vins_clairs")&&(
                      <div style={{marginTop:"8px"}}>
                        <button style={{...s.ghostSm,color:"#BA7517",borderColor:"#BA751744",width:"100%",justifyContent:"center",display:"flex",alignItems:"center",gap:"5px",padding:"6px 10px"}}
                          onClick={()=>{if(window.confirm(`Passer le fût "${selectedT.id}" en Vin de réserve ?`)) passerEnReserve(selectedT.id);}}>
                          <i className="ti ti-arrow-right" style={{fontSize:"12px"}}/>
                          Passer en Vin de réserve
                        </button>
                      </div>
                    )}
                    <div style={{display:"flex",gap:"6px",marginTop:"6px",paddingTop:"10px",borderTop:"1px solid #e8dcc6"}}>
                      <button style={{...s.ghostSm,color:"#5a4a30"}} onClick={()=>openEditFut(selectedT)}>
                        <i className="ti ti-pencil" style={{marginRight:"3px"}}/>Modifier
                      </button>
                      <button style={{...s.ghostSm,color:"#185FA5",borderColor:"#4a90d9"}} onClick={()=>{setDivisionFut(selectedT);setDivisionForm({volAOC:Math.max(0,(selectedT.contenuActuel||0)-(parseFloat(selectedT.volumeRI)||0)),volRI:parseFloat(selectedT.volumeRI)||0});setShowDivisionForm(true);}}>
                        <i className="ti ti-scissors" style={{marginRight:"3px"}}/>Diviser
                      </button>
                      <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#A32D2D33"}} onClick={()=>deleteFut(selectedT.id)}>
                        <i className="ti ti-trash" style={{marginRight:"3px"}}/>Supprimer
                      </button>
                    </div>
                  </div>
                </div>
                {/* Colonne droite - onglets */}
                <div style={s.card}>
                  <div style={{display:"flex",borderBottom:"1px solid #cfc0a0",marginBottom:"16px",gap:"0"}}>
                    {[["historique","Historique"],["degustations",`Vins & dégustations (${campagnesDuFut(selectedT.id).length})` ]].map(([tab,lbl])=>(
                      <button key={tab} style={s.tabBtn(ficheTab===tab)} onClick={()=>setFicheTab(tab)}>{lbl}</button>
                    ))}
                  </div>

                  {ficheTab==="degustations"&&<VinsSuccessifs futId={selectedT.id}/>}
                  {ficheTab==="mouvements"&&(
                    <div>
                      {selectedMvts.length===0&&<div style={{color:"#8a7248",fontSize:"13px"}}>Aucun mouvement enregistré.</div>}
                      {selectedMvts.map(m=><MvtRow key={m.id} m={m}/>)}
                    </div>
                  )}

                  {ficheTab==="historique"&&(()=>{
                    const mvtsParAn = {};
                    selectedMvts.forEach(m=>{ const y=m.date?m.date.slice(0,4):"?"; if(!mvtsParAn[y]) mvtsParAn[y]=[]; mvtsParAn[y].push(m); });
                    // Inclure les assemblages lies a ce fut (source ou retour reserve)
                    assemblages.forEach(a=>{
                      const srcMatch = (a.sources||[]).find(src=>src.id===selectedT?.id);
                      const retourMatch = (a.destRetours||[]).find(r=>r.id===selectedT?.id);
                      const retourRIMatch = (a.destRetoursRI||[]).find(r=>r.id===selectedT?.id);
                      if(srcMatch||retourMatch||retourRIMatch) {
                        const y = a.date?a.date.slice(0,4):"?";
                        if(!mvtsParAn[y]) mvtsParAn[y]=[];
                        mvtsParAn[y].push({
                          date:a.date,
                          type:"assemblage",
                          notes:srcMatch?`Assemblage "${a.nomCuvee}" — Source (${srcMatch.volume} L)`:retourMatch?`Assemblage "${a.nomCuvee}" — Retour réserve (${retourMatch.volume} L)`:`Assemblage "${a.nomCuvee}" — Retour RI (${retourRIMatch.volume} L)`,
                          _isAssemblage:true,
                        });
                      }
                    });
                    const allYears=[...new Set(Object.keys(mvtsParAn))].sort().reverse();
                    return (
                      <div>
                        {allYears.length===0&&<div style={{color:"#9a8870",fontStyle:"italic",padding:"12px 0"}}>Aucun historique.</div>}
                        {allYears.length>0&&<div style={{marginBottom:"12px"}}>
                          <select style={{...s.sel,maxWidth:"160px",fontSize:"12px"}} value={ficheHistoAnnee} onChange={e=>setFicheHistoAnnee(e.target.value)}>
                            <option value="">Toutes les campagnes</option>
                            {allYears.map(y=><option key={y} value={y}>Campagne {y} ({(mvtsParAn[y]||[]).length} mvt)</option>)}
                          </select>
                        </div>}
                        {(ficheHistoAnnee?[ficheHistoAnnee]:allYears).map(year=>(
                          <div key={year} style={{marginBottom:"16px"}}>
                            <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#8B7355",borderBottom:"0.5px solid #d4c4a0",paddingBottom:"6px",marginBottom:"8px"}}>
                              Campagne {year}
                              {mvtsParAn[year]&&<span style={{fontSize:"11px",color:"#9a8870",fontWeight:400,marginLeft:"8px"}}>{mvtsParAn[year].length} mvt(s)</span>}
                            </div>
                            {(mvtsParAn[year]||[]).map((m,i)=>m._isAssemblage?(
                              <div key={i} style={{display:"flex",gap:"8px",padding:"5px 0",borderBottom:"0.5px solid #ede5d4",fontSize:"12px"}}>
                                <div style={{width:"80px",color:"#9a8870",flexShrink:0}}>{fmt(m.date)}</div>
                                <div style={{flex:1}}>
                                  <span style={{background:"#fff3cd",color:"#8B6000",borderRadius:"3px",padding:"1px 6px",fontSize:"10px",marginRight:"6px"}}>Assemblage</span>
                                  <span style={{color:"#6a5838"}}>{m.notes}</span>
                                </div>
                              </div>
                            ):(
                              <div key={i} style={{display:"flex",gap:"8px",padding:"5px 0",borderBottom:"0.5px solid #ede5d4",fontSize:"12px"}}>
                                <div style={{width:"80px",color:"#9a8870",flexShrink:0}}>{fmt(m.date)}{String(m.date||"").length>10&&<div style={{fontSize:"10px"}}>{String(m.date).slice(11,16)}</div>}</div>
                                <div style={{flex:1}}>
                                  <span style={{background:"#e8f0e8",color:"#2d6a00",borderRadius:"3px",padding:"1px 6px",fontSize:"10px",marginRight:"6px"}}>{typeLabel(m.type)}</span>
                                  {/* Cuvee */}
                                  {(()=>{
                                    const srcIds = m.futSource||[];
                                    const destId = m.futDest||m.entonnageCuveId;
                                    const marcMatch = m.notes&&m.notes.match(/Marc (\d+)/);
                                    const marcNum = marcMatch?marcMatch[1]:null;
                                    const vendangeSrc = marcNum ? vendanges.find(v=>String(v.numeroMarc)===String(marcNum)) : null;
                                    // Extract cuvee from notes "Entonnage depuis X - Marc Y - CuveeName"
                                    const cuveeMatch = m.notes&&m.notes.match(/Marc \d+ - (.+)$/);
                                    const cuveeNom = m.cuveeCreee||cuveeMatch?.[1]||null;
                                    return (<>
                                      {/* Mouvement sur plusieurs fûts : on n'affiche que ce fût + le nombre de fûts concernés */}
                                      {srcIds.length>1
                                        ? <span style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"0 6px",fontSize:"10px",color:"#6a5838",marginRight:"4px"}} title={srcIds.join(", ")}>opération sur {srcIds.length} fûts</span>
                                        : srcIds.filter(id=>id!==selectedT.id).map(id=>{ const t=getTonneau(id); return t?<span key={id} style={{color:"#8B7355",cursor:"pointer",textDecoration:"underline",marginRight:"4px"}} onClick={()=>{setSelectedFut(id);setFicheTab("historique");}}>{id}</span>:null; })}
                                      {m.groupeId&&m.nbFutsGroupe>1&&<span style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"0 6px",fontSize:"10px",color:"#6a5838",marginRight:"4px"}}>opération sur {m.nbFutsGroupe} fûts</span>}
                                      {m.produit&&<span style={{color:"#2C3E50",fontWeight:500,marginRight:"4px"}}>{m.produit}{m.dosage?` · ${m.dosage}`:""}{m.numeroLot?` · lot ${m.numeroLot}`:""}</span>}
                                      {m.volumeFut&&m.type!=="vidange"&&<span style={{color:"#6a5838",marginRight:"4px"}}>sur {m.volumeFut} L</span>}
                                      {m.quantiteProduit&&<span style={{background:"#d4edc0",color:"#2d6a00",borderRadius:"3px",padding:"0 6px",fontSize:"11px",fontWeight:600,marginRight:"4px"}}>= {m.quantiteProduit}</span>}
                                      {destId&&!srcIds.includes(destId)&&getTonneau(destId)&&<span style={{color:"#185FA5",cursor:"pointer",textDecoration:"underline",marginRight:"4px"}} onClick={()=>{setSelectedFut(destId);setFicheTab("historique");}}>→ {destId}</span>}
                                      {marcNum&&<span style={{background:"#2C3E50",color:"#fff",borderRadius:"4px",padding:"1px 7px",fontSize:"10px",fontWeight:600,cursor:"pointer",marginRight:"4px"}} onClick={()=>setView("vendanges")}>Marc {marcNum}</span>}
                                      {(m.denominationFut||cuveeNom||vendangeSrc?.cuveeCreee)&&<span style={{color:"#2C3E50",fontWeight:600,marginRight:"4px",fontSize:"12px"}}>{m.denominationFut||cuveeNom||vendangeSrc?.cuveeCreee}</span>}
                                      {m.marcsSources&&m.marcsSources.length>1&&(
                                        <div style={{marginTop:"4px",display:"flex",flexDirection:"column",gap:"2px"}}>
                                          {m.marcsSources.map((ms,i)=>(
                                            <div key={i} style={{fontSize:"10px",display:"flex",alignItems:"center",gap:"4px"}}>
                                              <span style={{background:"#2C3E50",color:"#fff",borderRadius:"3px",padding:"1px 5px",fontWeight:600}}>Marc {ms.marc}</span>
                                              <span style={{color:"#9a8870"}}>{ms.cuveNom}</span>
                                              <span style={{color:"#8B7355",fontFamily:"monospace",fontWeight:500}}>{ms.volumeHL} HL</span>
                                              {ms.cuveeCreee&&<span style={{color:"#2C3E50"}}>{ms.cuveeCreee}</span>}
                                            </div>
                                          ))}
                                        </div>
                                      )}
                                      {m.volume&&<span style={{color:"#8B7355",fontFamily:"monospace",marginLeft:"4px",fontWeight:500}}>{m.type==="entonnage"?(parseInt(m.volume)/100).toFixed(2)+" HL":m.volume+"L"}</span>}
                                    </>);
                                  })()}
                                  {m.notes&&<div style={{color:"#9a8870",fontStyle:"italic",fontSize:"11px"}}>{m.notes}</div>}
                                </div>
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    );
                  })()}

                </div>
              </div>
            </div>
          )}

        {/* -- VIGNE -- */}
        {view==="rendement"&&(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"20px",color:"#2C3E50"}}>Rendement</div>
              <div style={{display:"flex",gap:"8px",alignItems:"center"}}>
                <div style={{background:"#fff8e8",border:"0.5px solid #ffc107",borderRadius:"6px",padding:"6px 12px",fontSize:"12px"}}>
                  <span style={{color:"#9a7840"}}>Réserve RI actuelle : </span>
                  <strong style={{color:"#8B6000"}}>{(parseFloat(reserveRI.volumeKg)||0).toLocaleString()} kg</strong>
                  <button style={{...s.ghostSm,fontSize:"10px",marginLeft:"8px"}} onClick={()=>setShowReserveRIForm(true)}>Modifier</button>
                </div>
                <button style={s.btn} onClick={()=>{const r=rendementsAnnuels.find(x=>x.annee===new Date().getFullYear().toString()); setRendementForm({annee:new Date().getFullYear().toString(),rendementAutorise:r?.rendementAutorise||'',surface:r?.surface||'',reserveRI:r?.reserveRI||''});setShowRendementForm(true);}}>+ Saisir rendement</button>
              </div>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(320px,1fr))",gap:"16px"}}>
              {[...new Set([...vendanges.map(v=>v.annee), ...rendementsAnnuels.map(r=>r.annee)])].sort().reverse().map(annee=>{
                const vAnnee = vendanges.filter(v=>v.annee===annee);
                const kgRecoltes = vAnnee.filter(v=>v.destinationMarc!=="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                const kgPrestation = vAnnee.filter(v=>v.destinationMarc==="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                const kgMaison = vAnnee.filter(v=>!v.destinationMarc||v.destinationMarc==="maison").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                  + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0),0);
                const kgNegoce = vAnnee.filter(v=>v.destinationMarc==="negoce_total").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                  + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.kgVendusNegoce)||0),0);
                const rendAnnee = rendementsAnnuels.find(r=>r.annee===annee);
                const surfTotale = parseFloat(rendAnnee?.surface)||rendAnnee?.surfaceSnapshot||parcelles.filter(p=>statutParcelle(p)==="production").reduce((s,p)=>s+(parseFloat(p.surface)||0),0);
                const kgHaReel = surfTotale>0 ? Math.round(kgRecoltes/surfTotale) : 0;
                const kgHaAutorise = rendAnnee ? parseFloat(rendAnnee.rendementAutorise)||0 : 0;
                // Calcul AOC / RI / VO
                const kgMaxAOC = Math.round(surfTotale * kgHaAutorise);
                const kgMaxRI = Math.round(surfTotale * 10000);
                const kgAOC = Math.min(kgRecoltes, kgMaxAOC);
                const reserveBase = parseFloat(rendAnnee?.reserveRI)||parseFloat(reserveRI.volumeKg)||0;
                const riDejaConstituee = reserveBase;
                const riDispoFaire = Math.max(0, kgMaxRI - riDejaConstituee);
                const kgRI = kgMaxAOC>0 ? Math.max(0, Math.min(kgRecoltes - kgMaxAOC, riDispoFaire)) : 0;
                const kgVO = Math.max(0, kgRecoltes - kgMaxAOC - kgRI);
                const enSectionRI = kgHaAutorise>0 && kgHaReel>kgHaAutorise;
                const enVO = kgHaReel>10000;
                const reserveApres = reserveBase + kgRI;
                const reserveMax = kgMaxRI;
                return (
                  <div key={annee} style={{...s.card,borderLeft:enVO?"3px solid #8B0000":enSectionRI?"3px solid #cc2222":"3px solid #2C3E50"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#2C3E50"}}>Campagne {annee}</div>
                      <div style={{display:"flex",gap:"6px",alignItems:"center"}}>
                        {enVO&&<span style={{fontSize:"10px",background:"#fde8e8",color:"#8B0000",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"2px 8px",fontWeight:600}}>⚠ VO</span>}
                        {enSectionRI&&!enVO&&<span style={{fontSize:"10px",background:"#fff3cd",color:"#c47800",border:"1px solid #ffc107",borderRadius:"4px",padding:"2px 8px",fontWeight:600}}>⚠ Section RI</span>}
                        {vAnnee.length===0&&rendAnnee&&(
                          <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                            onClick={()=>{
                              if(window.confirm(`Supprimer la campagne ${annee} (rendement/RI saisis, sans aucune vendange associée) ?`)){
                                setRendementsAnnuels(prev=>prev.filter(r=>r.annee!==annee));
                                fbDelete("rendements", rendAnnee.id);
                              }
                            }}>Supprimer</button>
                        )}
                      </div>
                    </div>
                    {/* Surface en production */}
                    {surfTotale>0&&<div style={{background:"#f0f4f7",borderRadius:"6px",padding:"8px 12px",marginBottom:"10px",fontSize:"12px"}}>
                      <span style={{color:"#4A6274"}}>Surface en production : </span>
                      <strong style={{color:"#2C3E50"}}>{surfTotale.toFixed(4)} ha</strong>
                    </div>}
                    <div style={{display:"grid",gap:"6px",fontSize:"12px"}}>
                      {/* AOC */}
                      {kgHaAutorise>0&&<div style={{padding:"8px",background:"#eef4f0",borderRadius:"6px",border:"0.5px solid #a5c8b0"}}>
                        <div style={{fontWeight:500,color:"#2C3E50",marginBottom:"4px"}}>AOC Champagne</div>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:"2px"}}>
                          <span style={{color:"#6a8878"}}>Autorisé ({kgHaAutorise.toLocaleString()} kg/ha)</span>
                          <span style={{fontWeight:500}}>{kgMaxAOC.toLocaleString()} kg</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:"2px"}}>
                          <span style={{color:"#6a8878"}}>Récolté</span>
                          <span style={{fontWeight:500,color:"#2d6a00"}}>{kgAOC.toLocaleString()} kg</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between"}}>
                          <span style={{color:"#6a8878"}}>Restant à récolter</span>
                          <span style={{fontWeight:500,color:kgMaxAOC-kgAOC>0?"#c47800":"#2d6a00"}}>{Math.max(0,kgMaxAOC-kgAOC).toLocaleString()} kg</span>
                        </div>
                      </div>}
                      {/* RI */}
                      {enSectionRI&&<div style={{padding:"8px",background:"#fff8e8",borderRadius:"6px",border:"0.5px solid #ffc107"}}>
                        <div style={{fontWeight:500,color:"#8B6000",marginBottom:"4px"}}>Réserve Individuelle (RI)</div>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:"2px"}}>
                          <span style={{color:"#9a7840"}}>RI max total (10 000 kg/ha)</span>
                          <span style={{fontWeight:500}}>{kgMaxRI.toLocaleString()} kg</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:"2px"}}>
                          <span style={{color:"#9a7840"}}>RI constituée</span>
                          <span style={{fontWeight:500}}>{riDejaConstituee.toLocaleString()} kg</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:"2px"}}>
                          <span style={{color:"#9a7840"}}>RI dispo à faire</span>
                          <span style={{fontWeight:500,color:"#c47800"}}>{riDispoFaire.toLocaleString()} kg</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between",marginBottom:"2px"}}>
                          <span style={{color:"#9a7840"}}>Apport cette campagne</span>
                          <span style={{fontWeight:500,color:"#c47800"}}>{kgRI.toLocaleString()} kg</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between"}}>
                          <span style={{color:"#9a7840"}}>Réserve après campagne</span>
                          <span style={{fontWeight:500,color:"#c47800"}}>{reserveApres.toLocaleString()} kg</span>
                        </div>
                      </div>}
                      {/* VO */}
                      {enVO&&<div style={{padding:"8px",background:"#fde8e8",borderRadius:"6px",border:"0.5px solid #f0b4b4"}}>
                        <div style={{fontWeight:500,color:"#8B0000",marginBottom:"4px"}}>Vins d'Exploitation (VO)</div>
                        <div style={{display:"flex",justifyContent:"space-between"}}>
                          <span style={{color:"#9a5050"}}>Volume en VO</span>
                          <span style={{fontWeight:500,color:"#8B0000"}}>{kgVO.toLocaleString()} kg</span>
                        </div>
                      </div>}
                      {/* Résumé */}
                      <div style={{borderTop:"0.5px solid #d4c4a0",paddingTop:"6px",marginTop:"4px"}}>
                        {[
                          ["Total récolté", kgRecoltes.toLocaleString()+" kg", "#2C3E50"],
                          ["Conservé maison", Math.round(kgMaison).toLocaleString()+" kg", "#2d6a00"],
                          ["Vendu négoce", Math.round(kgNegoce).toLocaleString()+" kg", "#c47800"],
                          ...(kgPrestation>0?[["Prestation", kgPrestation.toLocaleString()+" kg", "#185FA5"]]:[]),
                        ].map(([lbl,val,col])=>(
                          <div key={lbl} style={{display:"flex",justifyContent:"space-between",padding:"3px 0",fontSize:"12px"}}>
                            <span style={{color:"#9a8870"}}>{lbl}</span>
                            <span style={{fontWeight:500,color:col}}>{val}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                    {/* Documents officiels de la campagne (PDF) : déclaration de récolte, parcellaire CIVC */}
                    {[
                      {cat:"declaration_recolte", titre:"Déclaration de récolte", nomDefaut:`Déclaration de récolte ${annee}`, nomSuivant:`Déclaration de récolte ${annee} - rectificative`, btnAjout:"+ Ajouter (rectificative…)", icon:"📄", bg:"#eef4f0", border:"#a5c8b0"},
                      {cat:"parcellaire_civc",    titre:"Parcellaire CIVC",       nomDefaut:`Parcellaire CIVC ${annee}`,        nomSuivant:`Parcellaire CIVC ${annee} - mise à jour`,         btnAjout:"+ Ajouter (mise à jour…)",   icon:"🗺️", bg:"#e6f0fb", border:"#a8c4e4"},
                    ].map(cfg=>{
                      const docsCat = pdfDocs.filter(p=>p.categorie===cfg.cat&&p.campagne===String(annee))
                        .sort((a,b)=>(a.dateUpload||"").localeCompare(b.dateUpload||""));
                      return (
                        <div key={cfg.cat} style={{borderTop:"0.5px solid #d4c4a0",marginTop:"10px",paddingTop:"10px",minWidth:0}}>
                          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:docsCat.length?"8px":0,gap:"8px",flexWrap:"wrap"}}>
                            <span style={{fontSize:"10px",letterSpacing:"0.08em",textTransform:"uppercase",color:"#9a8870",fontFamily:"monospace"}}>{cfg.titre}</span>
                            <button type="button" style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>ouvrirJustificatifs({cats:[cfg.cat], campagne:annee})}>📎 Gérer dans Justificatifs</button>
                          </div>
                          {docsCat.length===0
                            ? <div style={{fontSize:"11px",color:"#c47800",fontStyle:"italic",marginTop:"4px"}}>Aucun document joint pour {annee}.</div>
                            : <div style={{display:"grid",gap:"6px",gridTemplateColumns:"minmax(0,1fr)"}}>
                                {docsCat.map(pdf=>(
                                  <div key={pdf.id} style={{display:"flex",alignItems:"center",flexWrap:"wrap",gap:"6px 8px",padding:"8px 10px",background:cfg.bg,borderRadius:"6px",border:`0.5px solid ${cfg.border}`,minWidth:0,boxSizing:"border-box"}}>
                                    <span style={{fontSize:"14px",flexShrink:0}}>{cfg.icon}</span>
                                    <div style={{flex:"1 1 140px",minWidth:0}}>
                                      <div style={{fontSize:"12px",fontWeight:500,color:"#1a1205",wordBreak:"break-word"}}>{pdf.nom}</div>
                                      <div style={{fontSize:"10px",color:"#9a8870"}}>ajouté le {fmt(pdf.dateUpload)}</div>
                                    </div>
                                    <div style={{display:"flex",gap:"4px",marginLeft:"auto",flexShrink:0}}>
                                      <button style={{...s.btnSm,fontSize:"10px",padding:"4px 8px"}} onClick={()=>openPdf(pdf)}>Ouvrir</button>
                                    </div>
                                  </div>
                                ))}
                              </div>}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
              {vendanges.length===0&&<div style={{...s.card,color:"#9a8870",fontStyle:"italic"}}>Aucune donnée de vendange.</div>}
            </div>
          </div>
        )}

        {view==="parcelles"&&(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div>
                <div style={{fontFamily:"Georgia,serif",fontSize:"20px",color:"#2C3E50"}}>Parcelles</div>
                {(()=>{
                  const totalHa = parcelles.filter(p=>statutParcelle(p)==="production").reduce((s,p)=>s+(parseFloat(p.surface)||0),0);
                  const ha = Math.floor(totalHa);
                  const ares = Math.floor((totalHa-ha)*100);
                  const ca = Math.round(((totalHa-ha)*100-ares)*100);
                  return <div style={{fontSize:"12px",color:"#2C3E50",fontWeight:500,marginTop:"4px"}}>{parcelles.length} parcelle(s) — {ha}ha {String(ares).padStart(2,"0")}a {String(ca).padStart(2,"0")}ca</div>;
                })()}
              </div>
              <button style={s.btn} onClick={()=>{setParcelleForm({nom:"",cepage:"",certification:"BIO",surface:"",commune:"",observations:""});setEditingParcelle(null);setShowParcelleForm(true);}}>+ Ajouter</button>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(300px,1fr))",gap:"16px"}}>
              {parcelles.length===0&&<div style={{...s.card,color:"#9a8870",fontStyle:"italic"}}>Aucune parcelle. Ajoutez-en une pour commencer.</div>}
              {parcelles.map(p=>{
                const cepStyles = p.cepage ? getCepageStyle(p.cepage.split(" + ")[0]) : getCepageStyle("");
                return (
                <div key={p.id} style={{...s.card, borderLeft:`3px solid ${cepStyles.border}`}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"start"}}>
                    <div style={{flex:1}}>
                      <div style={{display:"flex",alignItems:"center",gap:"8px",marginBottom:"6px"}}>
                        <div style={{display:"flex",alignItems:"center",gap:"8px",marginBottom:"2px"}}>
                        <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#1a1205"}}>{p.nom}</div>
                        {statutParcelle(p)!=="production"&&<span style={{fontSize:"10px",background:"#fde8b8",color:"#8B5E00",borderRadius:"3px",padding:"1px 6px",fontWeight:500}}>{labelStatutParcelle(p)}</span>}
                        {statutParcelle(p)==="production"&&p.anneePlantation&&<span style={{fontSize:"10px",background:"#d4edc0",color:"#2d6a00",borderRadius:"3px",padding:"1px 6px",fontWeight:500}}>En production</span>}
                      </div>
                        {p.certification&&(
                          <span style={{fontSize:"10px",padding:"1px 6px",borderRadius:"3px",fontFamily:"monospace",fontWeight:500,
                            background:p.certification==="BIO"?"#d4edc0":p.certification==="NON BIO"?"#ede5d4":p.certification==="C1"?"#E8E0D0":p.certification==="C2"?"#fce8a8":"#fad4a0",
                            color:p.certification==="BIO"?"#2d6a00":p.certification==="NON BIO"?"#5f5e5a":p.certification==="C1"?"#8b5e0a":p.certification==="C2"?"#7a4800":"#6b3a00"}}>
                            {p.certification}
                          </span>
                        )}
                      </div>
                      {p.cepage&&<div style={{marginBottom:"6px",display:"flex",flexWrap:"wrap",gap:"4px"}}>
                        {p.cepage.split(" + ").map((c,i)=>{ const st=getCepageStyle(c); return <span key={i} style={{background:st.bg,color:st.color,border:`0.5px solid ${st.border}`,borderRadius:"4px",padding:"2px 8px",fontSize:"11px",fontWeight:500}}>🍇 {c.trim()}</span>; })}
                      </div>}
                      {p.commune&&<div style={{fontSize:"12px",color:"#9a8870",marginBottom:"4px"}}>📍 {p.commune}</div>}
                      {p.surface&&<div style={{fontSize:"12px",color:"#2C3E50",fontWeight:500,marginBottom:"4px"}}>📐 {p.surface} ha</div>}
                      {p.observations&&<div style={{fontSize:"11px",color:"#7a6840",fontStyle:"italic",marginTop:"6px",padding:"6px",background:"#F8F6F2",borderRadius:"4px"}}>{p.observations}</div>}
                      <div style={{display:"flex",gap:"6px",marginTop:"8px"}}>
                        <button style={{...s.ghostSm,fontSize:"10px",flex:1}} onClick={()=>{setApportForm({date:new Date().toISOString().slice(0,10),heure:"",operateur:"",nbCagettes:"",poidsNet:"",campagne:new Date().getFullYear().toString(),notes:"",numeroMarc:""});setEditingApport(null);setShowApportForm(p.id);}}>
                          + Ajouter un apport
                        </button>
                        <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>setShowApportsPanel(prev=>({...prev,[p.id]:true}))}>
                          📄 Apports
                        </button>
                      </div>
                    </div>
                    <div style={{display:"flex",gap:"4px",flexShrink:0}}>
                      <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setParcelleForm({nom:p.nom,cepage:p.cepage||"",certification:p.certification||"BIO",surface:p.surface||"",commune:p.commune||"",observations:p.observations||""});setEditingParcelle(p);setShowParcelleForm(true);}}>Mod.</button>
                      <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                        onClick={()=>{if(window.confirm("Supprimer cette parcelle ?")) { setParcelles(prev=>prev.filter(x=>x.id!==p.id)); deleteParcelleFb(p.id); }}}>Sup.</button>
                    </div>
                  </div>
                </div>
                );
              })}
            </div>
          </div>
        )}

        {false&&view==="vigne" && (()=>{
          const allTraits = [...traitements].sort((a,b)=>new Date(b.date)-new Date(a.date));
          const campagnes = [...new Set(allTraits.map(t=>t.campagne))].sort().reverse();
          const traitsFiltres = filterTraitAn ? allTraits.filter(t=>t.campagne===filterTraitAn) : allTraits;
          const biodyFiltres  = filterTraitAn ? biodynamies.filter(b=>b.campagne===filterTraitAn) : biodynamies;
          const amendFiltres  = filterTraitAn ? amendements.filter(a=>a.campagne===filterTraitAn) : amendements;
          const cuivreParCampagne = {};
          campagnes.forEach(c=>{
            cuivreParCampagne[c] = allTraits.filter(t=>t.campagne===c).reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0);
          });
          const closed = isCampagneClosed(filterTraitAn);
          return (
            <div>
              {/* Header */}
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"14px",flexWrap:"wrap",gap:"8px"}}>
                <div style={{fontSize:"13px",color:"#7a6840"}}>{allTraits.length} traitement(s)</div>
                <div style={{display:"flex",gap:"8px",alignItems:"center"}}>
                  {filterTraitAn && !closed && (
                    <button style={{...s.ghost,fontSize:"11px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>cloturerCampagne(filterTraitAn)}>
                      Cloture campagne {filterTraitAn}
                    </button>
                  )}
                  {filterTraitAn && closed && (
                    <div style={{display:"flex",alignItems:"center",gap:"8px"}}>
                      <span style={{background:"#fdd0d0",color:"#cc2222",borderRadius:"4px",padding:"3px 10px",fontSize:"11px",fontFamily:"monospace"}}>Campagne {filterTraitAn} cloturee</span>
                      <button style={{...s.ghost,fontSize:"10px"}} onClick={()=>rouvrirCampagne(filterTraitAn)}>Rouvrir</button>
                    </div>
                  )}
                  {!closed && vigneTab==="traitements" && (
                    <button style={s.btn} onClick={()=>{setTraitForm({...TRAIT_EMPTY,campagne:filterTraitAn||new Date().getFullYear().toString()});setEditingTrait(null);setShowTraitForm(true);}}>
                      + Traitement
                    </button>
                  )}
                  {vigneTab==="traitements" && filterTraitAn && traitsFiltres.length>0 && (
                    <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportTraitementsPDF(filterTraitAn,traitsFiltres)}>↓ PDF</button>
                  )}
                  {!closed && vigneTab==="biodynamie" && (
                    <button style={s.btn} onClick={()=>{setBiodyForm(f=>({...f,campagne:filterTraitAn||new Date().getFullYear().toString()}));setShowBiodyForm(true);}}>
                      + Biodynamie
                    </button>
                  )}
                  {!closed && vigneTab==="amendements" && (
                    <button style={s.btn} onClick={()=>{setAmendForm(f=>({...f,campagne:filterTraitAn||new Date().getFullYear().toString()}));setShowAmendForm(true);}}>
                      + Amendement
                    </button>
                  )}
                  {vigneTab==="biodynamie" && filterTraitAn && biodyFiltres.length>0 && (
                    <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportBiodynamiePDF(filterTraitAn,biodyFiltres)}>↓ PDF</button>
                  )}
                  {vigneTab==="amendements" && filterTraitAn && amendFiltres.length>0 && (
                    <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportAmendementsPDF(filterTraitAn,amendFiltres,getSurfaceExploitee(filterTraitAn))}>↓ PDF</button>
                  )}
                </div>
              </div>

              {/* Filtre campagne */}
              <div style={{display:"flex",gap:"6px",marginBottom:"14px",flexWrap:"wrap",alignItems:"center"}}>
                <span style={{fontSize:"10px",letterSpacing:"0.1em",textTransform:"uppercase",color:"#9a8870",fontFamily:"monospace",marginRight:"4px"}}>Campagne :</span>
                {campagnes.map(c=>(
                  <button key={c} onClick={()=>setFilterTraitAn(c)}
                    style={{padding:"4px 10px",borderRadius:"4px",border:`0.5px solid ${filterTraitAn===c?"#2d6a00":"#d4c4a0"}`,background:filterTraitAn===c?"#d4edc0":"transparent",color:filterTraitAn===c?"#2d6a00":"#9a8870",fontSize:"11px",cursor:"pointer",fontFamily:"monospace",display:"flex",alignItems:"center",gap:"4px"}}>
                    {c}
                    {isCampagneClosed(c)&&<span style={{fontSize:"9px",color:"#cc2222"}}>cloturee</span>}
                    <span style={{background:cuivreParCampagne[c]>3000?"#fdd0d0":cuivreParCampagne[c]>2000?"#E8E0D0":"#d4edc0",color:cuivreParCampagne[c]>3000?"#cc2222":cuivreParCampagne[c]>2000?"#c47800":"#2d6a00",borderRadius:"3px",padding:"0 4px",fontSize:"10px",fontWeight:500}}>
                      {(cuivreParCampagne[c]/1000).toFixed(2)}kg Cu
                    </span>
                  </button>
                ))}
              </div>

              {/* KPIs */}
              {filterTraitAn && vigneTab==="traitements" && (()=>{
                const cu = cuivreParCampagne[filterTraitAn]||0;
                return (
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(120px,1fr))",gap:"8px",marginBottom:"14px"}}>
                    {[
                      {lbl:"Traitements",val:traitsFiltres.length},
                      {lbl:"Total Cuivre",val:`${(cu/1000).toFixed(3)}kg`,col:cu>3000?"#cc2222":cu>2000?"#c47800":"#1a7a40"},
                      {lbl:"Avril",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="04").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Mai",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="05").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Juin",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="06").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Juillet",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="07").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                      {lbl:"Aout",val:`${traitsFiltres.filter(t=>t.date?.slice(5,7)==="08").reduce((s,t)=>s+(parseFloat(t.cuivreTotal)||0),0)}g`,col:"#185FA5"},
                    ].map((k,i)=>(
                      <div key={i} style={{...s.card,padding:"10px 12px"}}>
                        <div style={s.lbl}>{k.lbl}</div>
                        <div style={{fontSize:"16px",fontWeight:500,color:k.col||"#8B7355",lineHeight:1.2}}>{k.val}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {filterTraitAn && vigneTab==="amendements" && (()=>{
                const nTot = amendFiltres.reduce((s,a)=>s+(parseFloat(a.nTotal)||0),0);
                const surfTot = amendFiltres.reduce((s,a)=>s+(parseFloat(a.surface)||0),0);
                const parProduit = {};
                amendFiltres.forEach(a=>{ if(a.produit) parProduit[a.produit]=(parProduit[a.produit]||0)+(parseFloat(a.nTotal)||0); });
                return (
                  <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(120px,1fr))",gap:"8px",marginBottom:"14px"}}>
                    {[
                      {lbl:"Amendements",val:amendFiltres.length},
                      {lbl:"Total azote",val:`${Math.round(nTot*100)/100} kg N`,col:"#2d6a00"},
                      {lbl:"Surface amendée",val:`${Math.round(surfTot*1000)/1000} ha`},
                      {lbl:"Surface exploitée ✎",val:`${getSurfaceExploitee(filterTraitAn)} ha`,onClick:()=>modifierSurfaceExploitee(filterTraitAn)},
                      {lbl:"N/ha exploitation",val:getSurfaceExploitee(filterTraitAn)>0?`${Math.round(nTot/getSurfaceExploitee(filterTraitAn)*100)/100} kg`:"-",col:"#2d6a00",fort:true},
                      ...Object.entries(parProduit).filter(([,v])=>v>0).map(([p,v])=>({lbl:p,val:`${Math.round(v*100)/100} kg N`,col:"#185FA5"})),
                    ].map((k,i)=>(
                      <div key={i} onClick={k.onClick} title={k.onClick?"Cliquer pour modifier":undefined} style={{...s.card,padding:"10px 12px",cursor:k.onClick?"pointer":"default",border:k.fort?"1px solid #2d6a00":s.card.border}}>
                        <div style={s.lbl}>{k.lbl}</div>
                        <div style={{fontSize:"16px",fontWeight:500,color:k.col||"#8B7355",lineHeight:1.2}}>{k.val}</div>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {/* Onglets */}
              <div style={{display:"flex",borderBottom:"0.5px solid #d4c4a0",marginBottom:"16px"}}>
                {[["traitements","Traitements"],["biodynamie","Biodynamie"],["amendements","Amendements"],["stockprod","Stock Produits"]].map(([tab,lbl])=>(
                  <button key={tab} style={s.tabBtn(vigneTab===tab)} onClick={()=>setVigneTab(tab)}>{lbl}</button>
                ))}
              </div>

              {/* === TRAITEMENTS === */}
              {vigneTab==="traitements" && (
                <div style={s.card}>
                  <div style={{overflowX:"auto"}}>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                      <thead>
                        <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>
                          {["N°","Date","Surface","Produits","Cu/ha",""].map(h=>(
                            <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {traitsFiltres.map((t,i)=>{
                          const currentYear = new Date().getFullYear().toString();
                          const isHist = t.campagne !== currentYear;
                          const canEdit = !closed && !isHist;
                          return (
                            <tr key={t.id||i} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                              <td style={{padding:"8px 10px",fontFamily:"monospace",color:"#8B7355",fontWeight:500}}>N°{t.numero}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838"}}>{t.date}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838"}}>{t.surface}</td>
                              <td style={{padding:"8px 10px",maxWidth:"320px"}}>
                                <div style={{display:"flex",gap:"3px",flexWrap:"wrap"}}>
                                  {(t.produits||[]).map((p,j)=>(
                                    <span key={j} style={{background:p.matiereActive==="Cuivre"?"#E8E0D0":p.matiereActive==="Soufre"?"#e6f0fb":"#ede5d4",color:p.matiereActive==="Cuivre"?"#2C3E50":p.matiereActive==="Soufre"?"#185FA5":"#5f5e5a",borderRadius:"3px",padding:"1px 5px",fontSize:"10px",fontFamily:"monospace",whiteSpace:"nowrap"}}>
                                      {p.nom} {doseProduitTxt(p)}
                                    </span>
                                  ))}
                                </div>
                                {t.observations&&<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic",marginTop:"2px"}}>{t.observations}</div>}
                              </td>
                              <td style={{padding:"8px 10px",fontWeight:500,color:parseFloat(t.cuivreTotal)>400?"#cc2222":parseFloat(t.cuivreTotal)>200?"#c47800":"#1a7a40",fontFamily:"monospace",whiteSpace:"nowrap"}}>
                                {t.cuivreTotal?`${t.cuivreTotal}g`:"-"}
                              </td>
                              <td style={{padding:"8px 10px",whiteSpace:"nowrap"}}>
                                {canEdit ? (
                                  <div style={{display:"flex",gap:"3px"}}>
                                    <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setTraitForm({...TRAIT_EMPTY,...t});setEditingTrait(t);setShowTraitForm(true);}}>Mod.</button>
                                    <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                      onClick={()=>{if(window.confirm("Supprimer ?")){ setTraitements(prev=>prev.filter(x=>x.id!==t.id)); fbDelete("traitements",t.id||""); if(t.produits?.length>0 && t.surface) deduireStock([], 0, t.produits, t.surface); }}}>Sup.</button>
                                  </div>
                                ) : <span style={{fontSize:"10px",color:"#9a8870",fontStyle:"italic"}}>{closed?"cloture":""}</span>}
                              </td>
                            </tr>
                          );
                        })}
                        {traitsFiltres.length===0&&<tr><td colSpan={6} style={{padding:"20px",color:"#9a8870",textAlign:"center",fontStyle:"italic"}}>Aucun traitement pour cette campagne.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* === STOCK PRODUITS === */}
              {vigneTab==="stockprod" && (
                <div>
                  {/* Actions */}
                  <div style={{display:"flex",gap:"8px",marginBottom:"14px",flexWrap:"wrap",alignItems:"center"}}>
                    <button style={s.btnSm} onClick={()=>{setProduitForm(PRODUIT_EMPTY);setEditingStockProd(null);setShowStockProdForm(true);}}>+ Ajouter un produit</button>
                    <label style={{...s.btnSm,cursor:"pointer",background:"#F0EDE8",color:"#2C3E50",border:"0.5px solid #d4c4a0"}}>
                      {uploadingPdf?"Chargement...":"+ Ajouter une facture (PDF)"}
                      <input type="file" accept=".pdf" style={{display:"none"}} onChange={e=>{
                        const file=e.target.files[0];
                        if(file){ const nom=window.prompt("Nom du document",file.name.replace(".pdf","")); if(nom!==null) uploadFacture(file,nom||file.name); }
                        e.target.value="";
                      }}/>
                    </label>
                    <div style={{marginLeft:"auto",fontSize:"11px",color:"#9a8870"}}>{stockProduits.length} produit(s)</div>
                  </div>
                  {stockProduits.length>0&&(
                    <div style={s.card}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead>
                          <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>

                        {["Produit","N°AMM","Substance active","Teneur Cu g/kg|L","Stock actuel","Actions"].map(h=>(
                              <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {stockProduits.map((p,i)=>{
                            const stock = parseFloat(p.stockActuel)||0;
                            const init  = parseFloat(p.stockInitial)||0;
                            const pct   = init>0 ? Math.round(stock/init*100) : 100;
                            return (
                              <tr key={p.id} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                                <td style={{padding:"8px 10px"}}>
                                  <div style={{fontWeight:500,color:"#1a1205"}}>{p.nom}</div>
                                  {p.fournisseur&&<div style={{fontSize:"10px",color:"#9a8870"}}>{p.fournisseur}</div>}
                                  <div style={{fontSize:"10px",marginTop:"2px",color:(p.categorie||"traitement")==="amendement"?"#2d6a00":(p.categorie==="biodynamie"?"#7a5200":"#185FA5")}}>{{traitement:"🛡️ Traitements",amendement:"🌱 Amendements",biodynamie:"✨ Biodynamie"}[p.categorie||"traitement"]}</div>
                                </td>
                                <td style={{padding:"8px 10px",fontFamily:"monospace",fontSize:"11px",color:"#9a8870"}}>{p.nAmm||"-"}</td>
                                <td style={{padding:"8px 10px"}}>
                                  {(()=>{ const sa=p.substanceActive||p.matiereActive||"-";
                                    return <span style={{background:sa==="Cuivre"?"#E8E0D0":sa==="Soufre"?"#e6f0fb":"#ede5d4",color:sa==="Cuivre"?"#2C3E50":sa==="Soufre"?"#185FA5":"#5f5e5a",borderRadius:"3px",padding:"1px 6px",fontSize:"10px",fontFamily:"monospace"}}>{sa}</span>;
                                  })()}
                                </td>
                                <td style={{padding:"8px 10px",fontFamily:"monospace",fontWeight:500}}>
                                  {parseFloat(p.teneurCuivre)>0
                                    ?<span style={{color:"#c47800"}}>{p.teneurCuivre}g/{p.unite} <span style={{fontSize:"10px",color:"#9a8870",fontWeight:400}}>({Math.round(parseFloat(p.teneurCuivre)/10)}%)</span></span>
                                    :<span style={{color:"#9a8870"}}>-</span>}
                                </td>
                                <td style={{padding:"8px 10px"}}>
                                  <div style={{display:"flex",alignItems:"center",gap:"6px"}}>
                                    <button style={{background:"#f0f0f0",border:"none",borderRadius:"3px",width:"20px",height:"20px",cursor:"pointer",fontWeight:700,color:"#555"}} onClick={()=>updateStockProduit(p.id,-1)}>-</button>
                                    <span style={{fontWeight:500,color:stock<0?"#cc2222":stock===0?"#c47800":pct<20?"#c47800":"#1a7a40",minWidth:"50px",textAlign:"center",fontFamily:"monospace"}}>
                                      {stock} {p.unite}
                                    </span>
                                    <button style={{background:"#f0f0f0",border:"none",borderRadius:"3px",width:"20px",height:"20px",cursor:"pointer",fontWeight:700,color:"#555"}} onClick={()=>updateStockProduit(p.id,1)}>+</button>
                                  </div>
                                  <div style={{height:"3px",background:"#e8dcc6",borderRadius:"2px",marginTop:"4px",width:"80px"}}>
                                    <div style={{height:"100%",borderRadius:"2px",background:pct<20?"#cc2222":pct<50?"#c47800":"#1a7a40",width:`${Math.min(100,pct)}%`}}/>
                                  </div>
                                </td>
                                <td style={{padding:"8px 10px"}}>
                                  <div style={{display:"flex",gap:"3px"}}>
                                    <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setProduitForm({...PRODUIT_EMPTY,...p});setEditingStockProd(p);setShowStockProdForm(true);}}>Mod.</button>
                                    <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                      onClick={()=>{if(window.confirm("Supprimer ?")){ setStockProduits(prev=>prev.filter(x=>x.id!==p.id)); fbDelete("stockProduits",p.id); }}}>Sup.</button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {pdfFactures.length>0&&(
                    <div style={{...s.card,marginBottom:"14px"}}>
                      <div style={{...s.lbl,marginBottom:"8px"}}>Factures / BL</div>
                      <div style={{display:"grid",gap:"6px"}}>
                        {pdfFactures.map(pdf=>(
                          <div key={pdf.id} style={{display:"flex",alignItems:"center",gap:"10px",padding:"8px 12px",background:"#F0EDE8",borderRadius:"6px",border:"0.5px solid #d4c4a0"}}>
                            <div style={{width:"28px",height:"28px",background:"#fdd0d0",borderRadius:"4px",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                              <span style={{fontSize:"9px",fontWeight:500,color:"#cc2222",fontFamily:"monospace"}}>PDF</span>
                            </div>
                            <div style={{flex:1}}>
                              <div style={{fontWeight:500,color:"#1a1205",fontSize:"12px"}}>{pdf.nom}</div>
                              <div style={{fontSize:"10px",color:"#9a8870"}}>{pdf.dateUpload?.slice(0,10)}</div>
                            </div>
                            <button style={s.btnSm} onClick={()=>openPdfFacture(pdf)}>Ouvrir</button>
                            <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>deleteFacture(pdf.id)}>Sup.</button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {/* Catalogue rapide */}
                  {stockProduits.length===0&&(
                    <div style={{...s.card,marginBottom:"14px"}}>
                      <div style={{...s.lbl,marginBottom:"10px"}}>Ajout rapide depuis le catalogue</div>
                      <div style={{display:"flex",gap:"6px",flexWrap:"wrap"}}>
                        {CATALOGUE_PRODUITS.filter(c=>!stockProduits.find(p=>p.nAmm===c.nAmm)).map((c,i)=>(
                          <button key={i} onClick={()=>addFromCatalogue(c)}
                            style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"5px",padding:"6px 12px",fontSize:"11px",cursor:"pointer",color:"#2C3E50",fontFamily:"monospace",display:"flex",alignItems:"center",gap:"5px"}}>
                            <span style={{background:(c.substanceActive||c.matiereActive)==="Cuivre"?"#E8E0D0":(c.substanceActive||c.matiereActive)==="Soufre"?"#e6f0fb":"#ede5d4",color:(c.substanceActive||c.matiereActive)==="Cuivre"?"#2C3E50":"#185FA5",borderRadius:"3px",padding:"0 4px",fontSize:"9px"}}>{c.substanceActive||c.matiereActive}</span>
                            + {c.nom}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {vigneTab==="biodynamie" && (
                <div style={s.card}>
                  {biodyFiltres.length===0&&<div style={{color:"#9a8870",fontSize:"13px",padding:"12px 0",fontStyle:"italic"}}>Aucun passage biodynamique pour cette campagne.</div>}
                  {biodyFiltres.length>0&&(
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                      <thead>
                        <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>
                          {["Date","Surface","Produit","Observations",""].map(h=>(
                            <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {biodyFiltres.sort((a,b)=>new Date(a.date)-new Date(b.date)).map((b,i)=>(
                          <tr key={b.id} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                            <td style={{padding:"8px 10px",color:"#6a5838"}}>{b.date}</td>
                            <td style={{padding:"8px 10px",color:"#6a5838"}}>{b.surface}</td>
                            <td style={{padding:"8px 10px"}}>
                              <span style={{background:"#d4edc0",color:"#2d6a00",borderRadius:"3px",padding:"1px 8px",fontSize:"11px",fontFamily:"monospace",fontWeight:500}}>{b.produit}</span>
                            </td>
                            <td style={{padding:"8px 10px",color:"#7a6840",fontStyle:"italic",fontSize:"11px"}}>{b.observations}</td>
                            <td style={{padding:"8px 10px"}}>
                              {!closed&&(
                                <div style={{display:"flex",gap:"3px"}}>
                                  <button style={{...s.ghostSm,fontSize:"10px"}}
                                    onClick={()=>{setBiodyForm({campagne:b.campagne,date:b.date,surface:b.surface,produit:b.produit,observations:b.observations});setEditingBiody(b);setShowBiodyForm(true);}}>Mod.</button>
                                  <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                    onClick={()=>{if(window.confirm("Supprimer ?")){ setBiodynamies(prev=>prev.filter(x=>x.id!==b.id)); fbDelete("biodynamies",b.id); if(b.produit && b.surface && b.dose) deduireStock([], 0, [{nom:b.produit,dose:b.dose}], b.surface); }}}>Sup.</button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {/* === AMENDEMENTS === */}
              {vigneTab==="amendements" && (
                <div style={s.card}>
                  {amendFiltres.length===0&&<div style={{color:"#9a8870",fontSize:"13px",padding:"12px 0",fontStyle:"italic"}}>Aucun amendement pour cette campagne.</div>}
                  {amendFiltres.length>0&&(
                    <div style={{overflowX:"auto"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead>
                          <tr style={{borderBottom:"1px solid #d4c4a0",background:"#F0EDE8"}}>
                            {["Surface","Produit","Quantite","N total","N/ha","Observations",""].map(h=>(
                              <th key={h} style={{textAlign:"left",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500}}>{h}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {amendFiltres.sort((a,b)=>(a.timestamp||"").localeCompare(b.timestamp||"")).map((a,i)=>(
                            <tr key={a.id} style={{borderBottom:"1px solid #ede5d4",background:i%2===0?"transparent":"#F8F6F2"}}>
                              <td style={{padding:"8px 10px",color:"#6a5838",fontFamily:"monospace"}}>{a.surface} ha</td>
                              <td style={{padding:"8px 10px"}}>
                                <span style={{background:"#E8E0D0",color:"#2C3E50",borderRadius:"3px",padding:"1px 7px",fontSize:"11px",fontFamily:"monospace"}}>{a.produit}</span>
                              </td>
                              <td style={{padding:"8px 10px",color:"#6a5838",fontFamily:"monospace"}}>{a.quantite}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838",fontFamily:"monospace"}}>{a.nTotal}</td>
                              <td style={{padding:"8px 10px",color:"#6a5838",fontFamily:"monospace"}}>{a.nParHa}</td>
                              <td style={{padding:"8px 10px",color:"#7a6840",fontStyle:"italic",fontSize:"11px"}}>{a.parcelle?<span style={{fontStyle:"normal",color:"#2C3E50",marginRight:"6px"}}>{a.parcelle}</span>:null}{a.observations}</td>
                              <td style={{padding:"8px 10px"}}>
                                {!closed&&(
                                  <div style={{display:"flex",gap:"3px"}}>
                                    <button style={{...s.ghostSm,fontSize:"10px"}}
                                      onClick={()=>{setAmendForm({campagne:a.campagne,parcelle:a.parcelle||"",date:a.date||"",surface:a.surface,produit:a.produit,quantite:a.quantite,nTotal:a.nTotal,nParHa:a.nParHa,observations:a.observations,teneurAzote:a.teneurAzote||""});setEditingAmend(a);setShowAmendForm(true);}}>Mod.</button>
                                    <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                      onClick={()=>{if(window.confirm("Supprimer ?")){ setAmendements(prev=>prev.filter(x=>x.id!==a.id)); fbDelete("amendements",a.id); if(a.produit && a.quantite){ const sp=findStockProd(a.produit); if(sp){ const q=parseFloat(a.quantite.replace(/[^0-9.]/g,""))||0; const updated={...sp,stockActuel:String(Math.round(((parseFloat(sp.stockActuel)||0)+q)*100)/100)}; setStockProduits(prev=>prev.map(x=>x.id===sp.id?updated:x)); fbSave("stockProduits",sp.id,updated); } } }}}>Sup.</button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Documents PDF prestataires - traitements, biodynamie, amendements */}
              {["traitements","biodynamie","amendements"].includes(vigneTab) && filterTraitAn && (
                <div style={{...s.card,marginTop:"14px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px"}}>
                    <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Calendriers / documents prestataires</div>
                    {!closed && (
                      <label style={{...s.btnSm,cursor:"pointer",display:"flex",alignItems:"center",gap:"5px"}}>
                        {uploadingPdf?"Chargement...":"+ Ajouter PDF"}
                        <input type="file" accept=".pdf" style={{display:"none"}} onChange={e=>{
                          const file=e.target.files[0];
                          if(file){
                            const nom=window.prompt("Nom du document (ex: Calendrier Lorain 2026)", file.name.replace(".pdf",""));
                            if(nom!==null) uploadPdf(file, filterTraitAn, nom||file.name, vigneTab);
                          }
                          e.target.value="";
                        }}/>
                      </label>
                    )}
                  </div>
                  {pdfDocs.filter(p=>p.campagne===filterTraitAn&&(p.categorie||"traitements")===vigneTab).length===0&&(
                    <div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucun document pour cette campagne.</div>
                  )}
                  <div style={{display:"grid",gap:"8px"}}>
                    {pdfDocs.filter(p=>p.campagne===filterTraitAn&&(p.categorie||"traitements")===vigneTab).map(pdf=>(
                      <div key={pdf.id} style={{display:"flex",alignItems:"center",gap:"12px",padding:"10px 12px",background:"#F0EDE8",borderRadius:"6px",border:"0.5px solid #d4c4a0"}}>
                        <div style={{width:"32px",height:"32px",background:"#fdd0d0",borderRadius:"4px",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                          <span style={{fontSize:"10px",fontWeight:500,color:"#cc2222",fontFamily:"monospace"}}>PDF</span>
                        </div>
                        <div style={{flex:1}}>
                          <div style={{fontWeight:500,color:"#1a1205",fontSize:"13px"}}>{pdf.nom}</div>
                          <div style={{fontSize:"10px",color:"#9a8870",marginTop:"1px"}}>{pdf.dateUpload?.slice(0,10)}</div>
                        </div>
                        <button style={s.btnSm} onClick={()=>openPdf(pdf)}>
                          Ouvrir
                        </button>
                        {!closed&&(
                          <div style={{display:"flex",gap:"4px"}}>
                            <button style={s.ghostSm} onClick={()=>{
                              const n=window.prompt("Nouveau nom :", pdf.nom);
                              if(n&&n.trim()){
                                const updated={...pdf,nom:n.trim()};
                                setPdfDocs(prev=>prev.map(p=>p.id===pdf.id?updated:p));
                                fbSave("pdfDocs",pdf.id,updated);
                              }
                            }}>Renommer</button>
                            <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>deletePdf(pdf)}>Sup.</button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* -- VENDANGES -- */}
        {false&&view==="vendanges" && (
          <div style={{display:"grid",gridTemplateColumns:"clamp(200px,1fr,1fr) clamp(200px,260px,30vw)",gap:"16px",alignItems:"start"}}>

            {/* Colonne principale */}
            <div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"14px"}}>
                <div style={{fontSize:"13px",color:"#7a6840"}}>{vendanges.length} entree(s) de vendange</div>
                <button style={s.btn} onClick={()=>{setVendangeForm(VENDANGE_EMPTY);setEditingVendange(null);setShowVendangeForm(true);}}>
                  + Nouvelle entree
                </button>
              </div>

              {/* Filtre par campagne */}
              {[...new Set(vendanges.map(v=>v.annee))].length>1&&(
                <div style={{display:"flex",gap:"6px",marginBottom:"16px",flexWrap:"wrap",alignItems:"center"}}>
                  <span style={{fontSize:"10px",letterSpacing:"0.1em",textTransform:"uppercase",color:"#9a8870",fontFamily:"monospace",marginRight:"4px"}}>Campagne :</span>
                  <button onClick={()=>setFilterVendangeAn("")}
                    style={{padding:"4px 12px",borderRadius:"4px",border:`0.5px solid ${!filterVendangeAn?"#8B7355":"#d4c4a0"}`,background:!filterVendangeAn?"#f5e8cc":"transparent",color:!filterVendangeAn?"#2C3E50":"#9a8870",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}>
                    Toutes
                  </button>
                  {[...new Set(vendanges.map(v=>v.annee))].sort().reverse().map(an=>(
                    <button key={an} onClick={()=>setFilterVendangeAn(an)}
                      style={{padding:"4px 12px",borderRadius:"4px",border:`0.5px solid ${filterVendangeAn===an?"#2d6a00":"#d4c4a0"}`,background:filterVendangeAn===an?"#d4edc0":"transparent",color:filterVendangeAn===an?"#2d6a00":"#9a8870",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}>
                      {an} ({vendanges.filter(v=>v.annee===an).length})
                    </button>
                  ))}
                </div>
              )}

              {vendanges.length===0&&(
                <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                  <div style={{fontSize:"13px",marginBottom:"16px"}}>Aucune vendange enregistree. Commencez par creer vos parcelles puis saisissez les apports.</div>
                  <button style={s.btn} onClick={()=>{setVendangeForm(VENDANGE_EMPTY);setEditingVendange(null);setShowVendangeForm(true);}}>+ Premiere entree</button>
                </div>
              )}

              {/* Grouper par annee */}
              {[...new Set(vendanges.map(v=>v.annee))].sort().reverse().filter(an=>!filterVendangeAn||an===filterVendangeAn).map(annee=>{
                const vAnnee = vendanges.filter(v=>v.annee===annee);
                const volTotal = vAnnee.reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                return (
                  <div key={annee} style={{marginBottom:"20px"}}>
                    <div style={{display:"flex",alignItems:"center",gap:"10px",marginBottom:"10px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#2C3E50"}}>Campagne {annee}</div>
                      <div style={{flex:1,height:"0.5px",background:"#d4c4a0"}}/>
                      <div style={{display:"flex",gap:"12px",fontSize:"11px",color:"#9a8870",fontFamily:"monospace"}}>
                        <span>{vAnnee.length} apport(s)</span>
                        <span style={{color:"#2d6a00",fontWeight:500}}>{volTotal.toLocaleString()} kg</span>
                        {vAnnee.filter(v=>v.numeroMarc).length>0&&(
                          <span>{[...new Set(vAnnee.map(v=>v.numeroMarc).filter(Boolean))].sort().length} Marc(s)</span>
                        )}
                      </div>
                    </div>
                    {/* Recap rendement campagne */}
                    {(()=>{
                      const kgRecoltes = vAnnee.filter(v=>v.destinationMarc!=="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                const kgPrestation = vAnnee.filter(v=>v.destinationMarc==="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                      const kgMaison = vAnnee.filter(v=>!v.destinationMarc||v.destinationMarc==="maison").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                        + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0),0);
                      const kgNegoce = vAnnee.filter(v=>v.destinationMarc==="negoce_total").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                        + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.kgVendusNegoce)||0),0);
                      const rendAnnee = rendementsAnnuels.find(r=>r.annee===annee);
                      const surfTotale = parseFloat(rendAnnee?.surface)||rendAnnee?.surfaceSnapshot||parcelles.filter(p=>statutParcelle(p)==="production").reduce((s,p)=>s+(parseFloat(p.surface)||0),0);
                      const kgHaReel = surfTotale>0 ? Math.round(kgRecoltes/surfTotale) : 0;
                      const kgHaAutorise = rendAnnee ? parseFloat(rendAnnee.rendementAutorise)||0 : 0;
                      const enRI = kgHaAutorise>0 && kgHaReel>kgHaAutorise;
                      return (
                        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))",gap:"8px",marginBottom:"12px"}}>
                          <div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Total recolte</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#1a1205"}}>{kgRecoltes.toLocaleString()} kg</div>
                          </div>
                          <div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Conserve maison</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#2d6a00"}}>{Math.round(kgMaison).toLocaleString()} kg</div>
                          </div>
                          <div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Vendu negoce</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#c47800"}}>{Math.round(kgNegoce).toLocaleString()} kg</div>
                          </div>
                          {kgPrestation>0&&<div style={{...s.card,padding:"10px"}}>
                            <div style={s.lbl}>Prestation pressurage</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:"#185FA5"}}>{Math.round(kgPrestation).toLocaleString()} kg</div>
                          </div>}
                          {surfTotale>0&&<div style={{...s.card,padding:"10px",background:enRI?"#fde8e8":"transparent"}}>
                            <div style={s.lbl}>kg/ha {kgHaAutorise>0?"vs "+kgHaAutorise+" autorise":""}</div>
                            <div style={{fontSize:"16px",fontWeight:500,color:enRI?"#cc2222":"#1a1205"}}>{kgHaReel.toLocaleString()} kg/ha</div>
                            {enRI&&<div style={{fontSize:"10px",color:"#cc2222",fontWeight:500}}>Section RI +{(kgHaReel-kgHaAutorise).toLocaleString()} kg/ha</div>}
                          </div>}
                        </div>
                      );
                    })()}

                    {[...vAnnee].sort((a,b)=>new Date(b.date+"T"+(b.heure||"00:00"))-new Date(a.date+"T"+(a.heure||"00:00"))).map(v=>{
                      const parc = parcelles.find(p=>p.id===v.parcelleId);
                      return (
                        <div key={v.id} style={{...s.card,marginBottom:"10px",borderLeft:`3px solid ${v.destinationMarc==="prestation"?"#185FA5":v.destinationMarc&&v.destinationMarc!=="maison"?"#c47800":"#2d6a00"}`,background:v.destinationMarc==="prestation"?"#dde4ed":"white"}}>
                          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:"12px",marginBottom:"8px"}}>
                            <div>
                              {v.cuveeCreee&&<div style={{fontWeight:600,color:"#2C3E50",fontSize:"14px",marginBottom:"2px"}}>{v.cuveeCreee}</div>}
                              <div style={{display:"flex",alignItems:"center",gap:"8px",marginBottom:"2px"}}>
                                <div style={{fontWeight:500,color:"#1a1205",fontSize:"13px"}}>{parc?.nom||"Parcelle inconnue"}</div>
                                {v.numeroMarc&&(
                                  <span style={{background:"#f5e8cc",color:"#2C3E50",border:"0.5px solid #e0c050",borderRadius:"4px",padding:"1px 8px",fontSize:"11px",fontWeight:500,fontFamily:"monospace"}}>Marc {v.numeroMarc}</span>
                                )}
                                {v.typePressoir&&<span style={{fontSize:"11px",background:"#eef1f4",color:"#4A6274",border:"0.5px solid #b8c4cc",borderRadius:"4px",padding:"1px 8px",fontWeight:500}}>{v.typePressoir==="pai"?"PAI":"Pressoir traditionnel"}</span>}
                                {v.presseAilleurs&&<span style={{fontSize:"11px",background:"#fff3cd",color:"#8B6000",border:"0.5px solid #ffc107",borderRadius:"4px",padding:"1px 8px",fontWeight:500}}>🚚 Pressé ailleurs{v.lieuPressurage?" — "+v.lieuPressurage:""}</span>}
                              </div>
                              <div style={{display:"flex",alignItems:"center",gap:"5px",marginBottom:"2px"}}>
                                {parc?.certification&&(
                                  <span style={{fontSize:"10px",padding:"1px 5px",borderRadius:"3px",fontFamily:"monospace",fontWeight:500,
                                    background:parc.certification==="BIO"?"#d4edc0":parc.certification==="NON BIO"?"#ede5d4":"#E8E0D0",
                                    color:parc.certification==="BIO"?"#2d6a00":parc.certification==="NON BIO"?"#5f5e5a":"#8b5e0a"}}>
                                    {parc.certification}
                                  </span>
                                )}
                                <span style={{fontSize:"11px",color:"#9a8870"}}>{(()=>{ const ids=v.parcelleIds&&v.parcelleIds.length>0?v.parcelleIds:[v.parcelleId]; const cepages=[...new Set(ids.map(id=>parcelles.find(p=>p.id===id)?.cepage).filter(Boolean))].join(" + "); return cepages||(parc?.cepage||""); })()}{parc?.commune?` - ${parc.commune}`:""}</span>
                              </div>
                              <div style={{fontSize:"11px",color:"#7a6840",marginTop:"3px"}}>{fmt(v.date)}{v.heure?" - "+v.heure:""} - {v.operateur}</div>
                            </div>
                            <div>
                              <div style={s.lbl}>Volume recolte</div>
                              {v.poidsMarcKg&&<div style={{fontSize:"18px",fontWeight:500,color:"#2d6a00"}}>{parseInt(v.poidsMarcKg).toLocaleString()} kg</div>}
                              {v.volumeHL&&<div style={{fontSize:"13px",color:"#2d6a00"}}>{v.volumeHL} HL</div>}
                              {v.destinationMarc&&v.destinationMarc!=="maison"&&<div style={{fontSize:"11px",color:v.destinationMarc==="prestation"?"#185FA5":"#c47800",fontWeight:v.destinationMarc==="prestation"?600:400,marginTop:"3px"}}>{v.destinationMarc==="prestation"?"🔄 Prestation"+(v.clientPrestation?" — "+v.clientPrestation:""):(v.destinationMarc==="negoce_total"?"Negoce total":"Negoce partiel")+(v.clientNegoce?" — "+v.clientNegoce:"")}{v.kgVendusNegoce?" - "+parseInt(v.kgVendusNegoce).toLocaleString()+" kg":""}{v.kgPrestation?" - "+parseInt(v.kgPrestation).toLocaleString()+" kg":""}{v.numeroDAE?" - DAE: "+v.numeroDAE:""}</div>}
                            </div>
                            <div>
                              <div style={s.lbl}>Cuves destination</div>
                              {v.cuveTailleId&&<div style={{fontSize:"12px",color:"#6a5838"}}>Taille : <strong>{cuvesCuverie.find(c=>c.id===v.cuveTailleId)?.nom||v.cuveTailleId}</strong>{v.volumeTaille&&<span style={{color:"#9a8870"}}> - {v.volumeTaille} HL</span>}</div>}
                              {v.cuveCuveeId&&<div style={{fontSize:"12px",color:"#6a5838"}}>Cuvee A : <strong>{cuvesCuverie.find(c=>c.id===v.cuveCuveeId)?.nom||v.cuveCuveeId}</strong>{v.volumeCuvee&&<span style={{color:"#9a8870"}}> - {v.volumeCuvee} HL</span>}</div>}
                              {v.cuveCuveeBId&&<div style={{fontSize:"12px",color:"#6a5838"}}>Cuvee B : <strong>{cuvesCuverie.find(c=>c.id===v.cuveCuveeBId)?.nom||v.cuveCuveeBId}</strong>{v.volumeCuveeB&&<span style={{color:"#9a8870"}}> - {v.volumeCuveeB} HL</span>}</div>}
                              {!v.cuveTailleId&&!v.cuveCuveeId&&<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic"}}>Non renseigne</div>}
                            </div>
                            <div>
                              <div style={s.lbl}>Analyses</div>
                              {v.degreePotentiel&&<div style={{fontSize:"12px",color:"#6a5838"}}>Degre : <strong>{v.degreePotentiel}%</strong></div>}
                              {v.acidite&&<div style={{fontSize:"12px",color:"#6a5838"}}>Acidite : <strong>{v.acidite} g/L</strong></div>}
                              {v.so2&&<div style={{fontSize:"12px",color:"#6a5838"}}>SO2 : <strong>{v.so2} mg/L</strong></div>}
                              {v.ph&&<div style={{fontSize:"12px",color:"#6a5838"}}>pH : <strong>{v.ph}</strong></div>}
                            </div>
                            <div>
                              <div style={s.lbl}>Cuve reception</div>
                              {(v.cuveReception||v.nouvelleCuveNom)?(
                                <div style={{display:"inline-flex",alignItems:"center",background:"#eeedfe",color:"#533AB7",border:"0.5px solid #534ab744",borderRadius:"4px",padding:"2px 10px",fontFamily:"monospace",fontSize:"12px",fontWeight:500}}>
                                  {v.cuveReception||v.nouvelleCuveNom}
                                </div>
                              ):<div style={{fontSize:"11px",color:"#9a8870",fontStyle:"italic"}}>Non definie</div>}
                            </div>
                          </div>
                          {v.produitsAjoutes?.length>0&&(
                            <div style={{borderTop:"0.5px solid #ede5d4",paddingTop:"8px",marginTop:"4px"}}>
                              <div style={{...s.lbl,marginBottom:"5px"}}>Produits ajoutes</div>
                              <div style={{display:"flex",gap:"6px",flexWrap:"wrap"}}>
                                {v.produitsAjoutes.map(p=>(
                                  <div key={p.id} style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"4px",padding:"3px 10px",fontSize:"11px",color:"#2C3E50"}}>
                                    <strong>{p.nom}</strong>{p.dose?` - ${p.dose}`:""}{p.lot?` (Lot: ${p.lot})`:""}{p.date?` - ${p.date}`:""}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {v.observations&&<div style={{borderTop:"0.5px solid #ede5d4",paddingTop:"6px",marginTop:"6px",fontSize:"12px",color:"#6a5838"}}>📝 {v.observations}</div>}
                          <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",marginTop:"8px"}}>
                            <button style={{...s.ghostSm}} onClick={()=>openEditVendange(v)}>Modifier</button>
                            <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}}
                              onClick={()=>{if(window.confirm("Supprimer cet apport ?")) {
  setVendanges(prev=>prev.filter(x=>x.id!==v.id));
  deleteVendangeFb(v.id);
  // Deduire les volumes des cuves cuverie
  const updates = [
    {id:v.cuveTailleId, vol:v.volumeTaille},
    {id:v.cuveCuveeId, vol:v.volumeCuvee},
    {id:v.cuveCuveeBId, vol:v.volumeCuveeB},
    {id:v.cuveBourbesId, vol:v.volumeBourbes},
  ].filter(u=>u.id&&u.vol&&parseFloat(u.vol)>0);
  if(updates.length>0) {
    setCuvesCuverie(prev=>{
      const next = prev.map(c=>{
        const u = updates.find(u=>u.id===c.id);
        if(u) {
          const updated = majCuveContenu(c, (parseFloat(c.contenuActuelHL)||0)-(parseFloat(u.vol)||0));
          fbSave("cuvesCuverie", c.id, updated);
          return updated;
        }
        return c;
      });
      return next;
    });
  }
}}}>
                              Supprimer
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>

            {/* Colonne droite */}
            <div style={{display:"grid",gap:"16px"}}>

            {/* Tableau de bord rendement */}
            <div style={s.card}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px"}}>
                <span style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Rendement</span>
                <button style={s.btnSm} onClick={()=>setShowRendementForm(true)}>+ Saisir</button>
              </div>
              {[...new Set(vendanges.map(v=>v.annee))].sort().reverse().map(annee=>{
                const vAnnee = vendanges.filter(v=>v.annee===annee);
                const kgRecoltes = vAnnee.filter(v=>v.destinationMarc!=="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                const kgPrestation = vAnnee.filter(v=>v.destinationMarc==="prestation").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0);
                const kgMaison = vAnnee.filter(v=>!v.destinationMarc||v.destinationMarc==="maison").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                  + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0)-(parseFloat(v.kgVendusNegoce)||0),0);
                const kgNegoce = vAnnee.filter(v=>v.destinationMarc==="negoce_total").reduce((s,v)=>s+(parseFloat(v.poidsMarcKg)||0),0)
                  + vAnnee.filter(v=>v.destinationMarc==="negoce_partiel").reduce((s,v)=>s+(parseFloat(v.kgVendusNegoce)||0),0);
                const rendAnnee = rendementsAnnuels.find(r=>r.annee===annee);
                const surfTotale = parseFloat(rendAnnee?.surface)||rendAnnee?.surfaceSnapshot||parcelles.filter(p=>statutParcelle(p)==="production").reduce((s,p)=>s+(parseFloat(p.surface)||0),0);
                const kgHaReel = surfTotale>0 ? Math.round(kgRecoltes/surfTotale) : 0;
                const kgHaAutorise = rendAnnee ? parseFloat(rendAnnee.rendementAutorise)||0 : 0;
                const enRI = kgHaAutorise>0 && kgHaReel>kgHaAutorise;
                return (
                  <div key={annee} style={{borderBottom:"0.5px solid #ede5d4",paddingBottom:"10px",marginBottom:"10px"}}>
                    <div style={{fontWeight:500,color:"#2C3E50",fontSize:"13px",marginBottom:"6px"}}>Campagne {annee}</div>
                    <div style={{display:"grid",gap:"4px",fontSize:"12px"}}>
                      <div style={{display:"flex",justifyContent:"space-between"}}>
                        <span style={{color:"#9a8870"}}>Total recolte</span>
                        <span style={{fontWeight:500,color:"#1a1205"}}>{kgRecoltes.toLocaleString()} kg</span>
                      </div>
                      <div style={{display:"flex",justifyContent:"space-between"}}>
                        <span style={{color:"#9a8870"}}>Conserve maison</span>
                        <span style={{fontWeight:500,color:"#2d6a00"}}>{Math.round(kgMaison).toLocaleString()} kg</span>
                      </div>
                      <div style={{display:"flex",justifyContent:"space-between"}}>
                        <span style={{color:"#9a8870"}}>Vendu negoce</span>
                        <span style={{fontWeight:500,color:"#c47800"}}>{Math.round(kgNegoce).toLocaleString()} kg</span>
                      </div>
                      {surfTotale>0&&<div style={{display:"flex",justifyContent:"space-between"}}>
                        <span style={{color:"#9a8870"}}>kg/ha reel</span>
                        <span style={{fontWeight:500,color:enRI?"#cc2222":"#1a1205"}}>{kgHaReel.toLocaleString()} kg/ha</span>
                      </div>}
                      {kgPrestation>0&&<div style={{display:"flex",justifyContent:"space-between"}}>
                        <span style={{color:"#9a8870"}}>Prestation pressurage</span>
                        <span style={{fontWeight:500,color:"#185FA5"}}>{kgPrestation.toLocaleString()} kg</span>
                      </div>}
                      {kgHaAutorise>0&&<div style={{display:"flex",justifyContent:"space-between"}}>
                        <span style={{color:"#9a8870"}}>Rendement autorise</span>
                        <span style={{fontWeight:500,color:"#6a5838"}}>{kgHaAutorise.toLocaleString()} kg/ha</span>
                      </div>}
                      {enRI&&<div style={{marginTop:"6px",padding:"6px 10px",background:"#fde8e8",borderRadius:"4px",border:"1px solid #f0b4b4"}}>
                        <div style={{fontSize:"11px",fontWeight:500,color:"#cc2222"}}>Depassement - Section RI</div>
                        <div style={{fontSize:"11px",color:"#cc2222"}}>+{(kgHaReel-kgHaAutorise).toLocaleString()} kg/ha au-dela du rendement</div>
                      </div>}
                    </div>
                  </div>
                );
              })}
              {rendementsAnnuels.length===0&&vendanges.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucune donnee.</div>}
            </div>

            {/* Colonne droite - Parcelles */}
            <div style={s.card}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px"}}>
                <span style={{...s.lbl,marginBottom:0}}>Parcelles</span>
                <button style={s.btnSm} onClick={()=>{setParcelleForm({nom:"",cepage:"",surface:"",commune:""});setEditingParcelle(null);setShowParcelleForm(true);}}>+ Ajouter</button>
              </div>
              {parcelles.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucune parcelle. Ajoutez-en une pour commencer.</div>}
              {parcelles.map(p=>(
                <div key={p.id} style={{borderBottom:"0.5px solid #ede5d4",padding:"8px 0"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"start"}}>
                    <div style={{flex:1}}>
                      <div style={{display:"flex",alignItems:"center",gap:"6px",marginBottom:"2px"}}>
                        <div style={{fontSize:"13px",fontWeight:500,color:"#1a1205"}}>{p.nom}</div>
                        {p.certification&&(
                          <span style={{fontSize:"10px",padding:"1px 6px",borderRadius:"3px",fontFamily:"monospace",fontWeight:500,
                            background:p.certification==="BIO"?"#d4edc0":p.certification==="NON BIO"?"#ede5d4":p.certification==="C1"?"#E8E0D0":p.certification==="C2"?"#fce8a8":"#fad4a0",
                            color:p.certification==="BIO"?"#2d6a00":p.certification==="NON BIO"?"#5f5e5a":p.certification==="C1"?"#8b5e0a":p.certification==="C2"?"#7a4800":"#6b3a00"}}>
                            {p.certification}
                          </span>
                        )}
                      </div>
                      {p.cepage&&<div style={{fontSize:"11px",color:"#9a8870"}}>{p.cepage}</div>}
                      <div style={{fontSize:"11px",color:"#9a8870"}}>{p.commune||""}{p.surface?` - ${p.surface} ha`:""}</div>
                      {p.observations&&<div style={{fontSize:"10px",color:"#7a6840",fontStyle:"italic",marginTop:"2px"}}>{p.observations}</div>}
                      <div style={{fontSize:"10px",color:"#a8987e",marginTop:"2px"}}>{vendanges.filter(v=>v.parcelleId===p.id).length} apport(s)</div>
                    </div>
                    <div style={{display:"flex",gap:"4px"}}>
                      <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>{setParcelleForm({nom:p.nom,cepage:p.cepage||"",certification:p.certification||"BIO",surface:p.surface||"",commune:p.commune||"",observations:p.observations||""});setEditingParcelle(p);setShowParcelleForm(true);}}>Mod.</button>
                      <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                        onClick={()=>{if(window.confirm("Supprimer cette parcelle ?")) { setParcelles(prev=>prev.filter(x=>x.id!==p.id)); deleteParcelleFb(p.id); }}}>Sup.</button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
            </div>
          </div>
        )}

        {/* -- STOCK -- */}
        {false&&view==="stock" && (()=>{
          const now = new Date();
          const lots = [...stockBouteilles].sort((a,b)=>new Date(a.dateTirage)-new Date(b.dateTirage)).map(l=>({...l,
            mois: l.dateTirage ? Math.floor((now-new Date(l.dateTirage))/(1000*60*60*24*30.5)) : 0
          }));
          const lotsFiltre = lots.filter(l=>{
            if(stockTab==="champagne" && ["coteaux_blanc","coteaux_rouge","ratafia"].includes(l.typeProduit)) return false;
            if(stockTab!=="champagne" && (l.typeProduit||"champagne")!==stockTab) return false;
            if(filterStockCuvee && !l.cuvee.toLowerCase().includes(filterStockCuvee.toLowerCase())) return false;
            if(filterStockLieu && l.lieu!==filterStockLieu) return false;
            if(filterStockStatut && l.statut!==filterStockStatut) return false;
            if(filterStockFormat && stockTab==="champagne" && (l.format||"75cl")!==filterStockFormat) return false;
            if(filterStock15==="moins15" && l.mois>=15) return false;
            if(filterStock15==="plus15" && l.mois<15) return false;
            return true;
          });
          // Fusion pour Habille CRD et Habille Export uniquement
          const fusionMap = {};
          lotsFiltre.forEach(l=>{
            const shouldFuse = l.statut==="Habille CRD" || l.statut==="Habille Export";
            const k = shouldFuse ? l.cuvee+"|"+l.lot+"|"+l.statut : l.id;
            if(!fusionMap[k]) fusionMap[k] = {...l, _ids:[l.id], qteActuelle:parseInt(l.qteActuelle)||0};
            else { fusionMap[k].qteActuelle += parseInt(l.qteActuelle)||0; fusionMap[k]._ids.push(l.id); }
          });
          const lotsFusionnes = Object.values(fusionMap);

          const total = lots.reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
          const moins15 = lots.filter(l=>l.mois<15).reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
          const plus15 = lots.filter(l=>l.mois>=15).reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
          const alertes = lots.filter(l=>l.mois>=14&&!l.passage15).length;
          return (
            <div>
              {/* 1. KPIs */}
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(160px,1fr))",gap:"12px",marginBottom:"20px"}}>
                {[
                  {lbl:"Total en stock",val:total+" btl",sub:"tous formats",col:"#8B7355"},
                  {lbl:"< 15 mois",val:moins15+" btl",sub:"non commercialisables",col:"#cc2222"},
                  {lbl:"> 15 mois",val:plus15+" btl",sub:"commercialisables",col:"#1a7a40"},
                  {lbl:"Alertes 15 mois",val:alertes+" lot(s)",sub:"passent le cap ce mois",col:"#c47800"},
                ].map((k,i)=>(
                  <div key={i} style={s.card}>
                    <div style={s.lbl}>{k.lbl}</div>
                    <div style={{fontSize:"24px",fontWeight:500,color:k.col}}>{k.val}</div>
                    <div style={{fontSize:"11px",color:"#9a8870",marginTop:"3px"}}>{k.sub}</div>
                  </div>
                ))}
              </div>

              {/* Onglets type produit */}
              <div style={{display:"flex",gap:"4px",marginBottom:"16px",borderBottom:"1px solid #d4c4a0",paddingBottom:"0"}}>
                {[["champagne","Champagne"],["coteaux_blanc","Coteaux Blanc"],["coteaux_rouge","Coteaux Rouge"],["ratafia","Ratafia"]].map(([key,lbl])=>(
                  <button key={key} onClick={()=>{setStockTab(key);setFilterStockStatut("");setFilterStockFormat("");}} style={{padding:"8px 14px",border:"none",borderBottom:stockTab===key?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:stockTab===key?"#2C3E50":"#9a8870",fontWeight:stockTab===key?500:400,fontSize:"12px",cursor:"pointer",fontFamily:"Georgia,serif"}}>{lbl}</button>
                ))}
              </div>

              {/* Alertes */}
              {(()=>{
                const calcStock = (type) => coiffesStock.filter(c=>c.type===type||(type==="Export"&&c.type==="Export Magnum")).reduce((s,c)=>s+(c.operation==="achat"?parseInt(c.qte)||0:-(parseInt(c.qte)||0)),0);
                const alerteCoiffeCRD = calcStock("CRD") < 500;
                const alerteCoiffeMag = calcStock("CRD Magnum") < 20;
                const alerteCoiffeExp = calcStock("Export") < 500;
                const alerte15 = lots.filter(l=>l.mois>=14&&!l.passage15);
                const hasAlertes = alerteCoiffeCRD || alerteCoiffeExp || alerteCoiffeMag || alerte15.length>0;
                if(!hasAlertes) return null;
                return (
                  <div style={{marginBottom:"16px",display:"grid",gap:"8px"}}>
                    {alerte15.length>0&&(
                      <div style={{padding:"12px 16px",background:"#fff3cd",border:"1px solid #e8c888",borderRadius:"8px",display:"flex",alignItems:"center",gap:"10px"}}>
                        <span style={{fontSize:"18px"}}>!</span>
                        <div style={{flex:1}}>
                          <div style={{fontWeight:500,color:"#c47800",fontSize:"13px"}}>Lots approchant les 15 mois</div>
                          <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginTop:"4px"}}>
                            {alerte15.map(l=>(
                              <span key={l.id} style={{background:"#fff",color:"#c47800",border:"1px solid #e8c888",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>{l.cuvee} {l.millesime} - {l.format} - {l.mois}m</span>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                    {(alerteCoiffeCRD||alerteCoiffeExp||alerteCoiffeMag)&&(
                      <div style={{padding:"12px 16px",background:"#fde8e8",border:"1px solid #f0b4b4",borderRadius:"8px",display:"flex",alignItems:"center",gap:"10px"}}>
                        <span style={{fontSize:"18px"}}>!</span>
                        <div style={{flex:1}}>
                          <div style={{fontWeight:500,color:"#cc2222",fontSize:"13px"}}>Stock coiffes bas</div>
                          <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginTop:"4px"}}>
                            {alerteCoiffeCRD&&<span style={{background:"#fff",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>CRD 75cl : {calcStock("CRD")} coiffes (seuil 500)</span>}
                            {alerteCoiffeExp&&<span style={{background:"#fff",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>Export (75cl + Magnum) : {calcStock("Export")} coiffes (seuil 500)</span>}
                            {calcStock("CRD Magnum")<20&&<span style={{background:"#fff",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"1px 8px",fontSize:"11px"}}>CRD Magnum : {calcStock("CRD Magnum")} coiffes (seuil 20)</span>}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* 2. Filtres */}
              <div style={{display:"flex",gap:"8px",marginBottom:"16px",flexWrap:"wrap",alignItems:"center"}}>
                <input style={{...s.inp,maxWidth:"180px"}} placeholder="Recherche cuvee..." value={filterStockCuvee} onChange={e=>setFilterStockCuvee(e.target.value)}/>
                <select style={{...s.sel,maxWidth:"180px"}} value={filterStockLieu} onChange={e=>setFilterStockLieu(e.target.value)}>
                  <option value="">Tous les lieux</option>
                  {LIEUX_STOCK.map(l=><option key={l} value={l}>{l}</option>)}
                </select>
                {stockTab==="champagne"&&<select style={{...s.sel,maxWidth:"160px"}} value={filterStockFormat} onChange={e=>setFilterStockFormat(e.target.value)}>
                  <option value="">Tous formats</option>
                  <option value="75cl">75cl</option>
                  <option value="Magnum">Magnum</option>
                  <option value="Jeroboam">Jéroboam</option>
                </select>}
                <select style={{...s.sel,maxWidth:"220px"}} value={filterStockStatut} onChange={e=>setFilterStockStatut(e.target.value)}>
                  <option value="">Tous les statuts</option>
                  {[...TOUS_STATUTS_POSSIBLES,"Passage 15 mois (commercialisable)"].map(st=><option key={st} value={st}>{st}</option>)}
                </select>
                <select style={{...s.sel,maxWidth:"160px"}} value={filterStock15} onChange={e=>setFilterStock15(e.target.value)}>
                  <option value="">Tous ages</option>
                  <option value="moins15">Moins de 15 mois</option>
                  <option value="plus15">Plus de 15 mois</option>
                </select>
                {(filterStockLieu||filterStockStatut||filterStock15||filterStockCuvee)&&(
                  <button style={s.ghostSm} onClick={()=>{setFilterStockLieu("");setFilterStockStatut("");setFilterStock15("");setFilterStockCuvee("");}}>Reinitialiser</button>
                )}
                <span style={{marginLeft:"auto",fontSize:"11px",color:"#9a8870"}}>{lotsFusionnes.length} ligne(s) ({lotsFiltre.length} lots)</span>
              </div>

              {/* 3. Tableau */}
              {lotsFiltre.length===0&&(
                <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                  <div style={{fontSize:"32px",marginBottom:"12px"}}>Aucun lot en stock</div>
                  <div style={{fontSize:"13px"}}>Creez un tirage pour alimenter automatiquement le stock.</div>
                </div>
              )}
              {lotsFiltre.length>0&&(
                <div style={{...s.card,padding:0,marginBottom:"24px"}}>
                  <div style={{maxHeight:"65vh",overflowY:"auto",overflowX:"auto",borderRadius:"8px"}}>
                  <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                    <thead>
                      <tr style={{background:"#F0EDE8",borderBottom:"1px solid #d4c4a0"}}>
                        {["Cuvee","Millesime","N° Lot","Format","Date tirage","Age","Statut","Lieu","Qte actuelle","Actions"].map(h=>(
                          <th key={h} style={{textAlign:"left",padding:"10px 12px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#9a8870",fontWeight:500,position:"sticky",top:0,background:"#F0EDE8",zIndex:1,boxShadow:"0 1px 0 #d4c4a0"}}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {lotsFusionnes.map((l,i)=>(
                        <tr key={l.id} style={{borderBottom:"1px solid #ede5d4",background:l.mois>=14&&!l.passage15?"#fff8e8":i%2===0?"#ffffff":"#fffbf5"}}>
                          <td style={{padding:"10px 12px",fontWeight:500,color:"#1a1205"}}>{l.cuvee}{l.isBio&&<span style={{marginLeft:"6px",fontSize:"10px",background:"#2d6a00",color:"#fff",borderRadius:"3px",padding:"1px 5px",fontWeight:600}}>🌿</span>}</td>
                          <td style={{padding:"10px 12px",color:"#6a5838",fontFamily:"monospace"}}>{l.millesime||"-"}</td>
                          <td style={{padding:"10px 12px",color:"#9a8870",fontFamily:"monospace",fontSize:"11px"}}>{l.lot||"-"}</td>
                          <td style={{padding:"10px 12px",color:"#6a5838"}}>{l.format}</td>
                          <td style={{padding:"10px 12px",color:"#9a8870"}}>{fmt(l.dateTirage)}</td>
                          <td style={{padding:"10px 12px"}}>
                            <span style={{background:l.passage15?"#d4f0dd":l.mois>=14?"#fff3cd":"#fde8e8",color:l.passage15?"#1a7a40":l.mois>=14?"#c47800":"#cc2222",borderRadius:"12px",padding:"2px 8px",fontSize:"11px",fontWeight:500}}>{l.mois}m</span>
                            {l.mois>=14&&!l.passage15&&<span style={{marginLeft:"4px",fontSize:"10px",color:"#c47800",fontWeight:"bold"}}>!</span>}
                          </td>
                          <td style={{padding:"10px 12px"}}>
                            <span style={{background:(STATUT_COLORS[l.statut]||{bg:"#e8f0e8"}).bg,color:(STATUT_COLORS[l.statut]||{color:"#2d6a00"}).color,borderRadius:"4px",padding:"2px 8px",fontSize:"10px"}}>{l.statut}</span>
                          </td>
                          <td style={{padding:"10px 12px"}}><span style={{background:(LIEU_COLORS[l.lieu]||{bg:"#ede5d4"}).bg,color:(LIEU_COLORS[l.lieu]||{color:"#6a5838"}).color,borderRadius:"4px",padding:"2px 8px",fontSize:"10px"}}>{l.lieu}</span></td>
                          <td style={{padding:"10px 12px",fontWeight:600,color:"#8B7355",fontFamily:"monospace",fontSize:"14px"}}>{l.qteActuelle}</td>
                          <td style={{padding:"10px 12px"}}>
                            <div style={{display:"flex",gap:"4px"}}>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#185FA5",borderColor:"#b4d0f0"}}
                                onClick={()=>setLotAction({lot:l,action:"mouvement"})}>Mouvement</button>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#1a7a40",borderColor:"#b4d0b4"}}
                                onClick={()=>{setSortieForm({lotId:l._ids?l._ids[0]:l.id,_ids:l._ids||[l.id],qteMax:parseInt(l.qteActuelle)||0,cuvee:l.cuvee,millesime:l.millesime,format:l.format,date:new Date().toISOString().slice(0,10),qte:"",notes:""});setShowSortieForm(true);}}>Sortie</button>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#8B5A2B",borderColor:"#d4b48c"}}
                                onClick={()=>openEditLot(l)}>Modifier</button>
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#2C3E50",borderColor:"#d4c4a0"}}
                                onClick={()=>{setDivPreview(null);setLotAction({lot:l,action:"diviser"});}}>Diviser</button>
                              {l.linkedLotId&&(!l._ids||l._ids.length===1)&&stockBouteilles.find(x=>x.id===l.linkedLotId)&&(
                                <button style={{...s.ghostSm,fontSize:"10px",color:"#c47800",borderColor:"#e8c888"}}
                                  onClick={()=>annulerDivision(l)}>Annuler la division</button>
                              )}
                              {l.mois>=14&&!l.passage15&&(
                                <button style={{...s.ghostSm,fontSize:"10px",color:"#1a7a40",borderColor:"#b4d4b4",fontWeight:500}}
                                  onClick={()=>{if(window.confirm("Confirmer le passage en +15 mois pour ce lot ?")){const upd={...l,passage15:true};setStockBouteilles(prev=>prev.map(x=>x.id===l.id?upd:x));fbSave("stockBouteilles",l.id,upd);}}}> Confirmer +15m</button>
                              )}
                              <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                                onClick={()=>{if((l.qteActuelle||0)>0)return alert("Impossible de supprimer un lot avec du stock restant ("+l.qteActuelle+" btl). Faites une sortie pour vider le stock.");if(window.confirm("Supprimer ce lot ?")){setStockBouteilles(prev=>prev.filter(x=>x.id!==l.id));fbDelete("stockBouteilles",l.id);}}}>Sup.</button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </div>
                </div>
              )}

              {/* Totaux (respecte les filtres actifs) - tableau croise quand 2 criteres sont selectionnes */}
              {lotsFiltre.length>0 && (()=>{
                const totalGeneral = lotsFiltre.reduce((s,l)=>s+(parseInt(l.qteActuelle)||0),0);
                const dims = groupByStock;
                const DIM_LABELS = {cuvee:"Cuvée",lieu:"Lieu",age:"Âge"};
                const dimVal = (dim,l) => dim==="cuvee" ? l.cuvee+(l.millesime?" "+l.millesime:"") : dim==="lieu" ? (l.lieu||"-") : (l.mois>=15 ? "≥ 15 mois" : "< 15 mois");
                const sortVals = (dim,vals) => {
                  if(dim==="age") return ["< 15 mois","≥ 15 mois"].filter(v=>vals.includes(v));
                  if(dim==="lieu") return [...LIEUX_STOCK.filter(v=>vals.includes(v)), ...vals.filter(v=>!LIEUX_STOCK.includes(v))];
                  return [...vals].sort((a,b)=>a.localeCompare(b));
                };
                const barColor = "#c9a876";

                let content;
                if(dims.length===0) {
                  content = <div style={{fontSize:"11px",color:"#9a8870",marginBottom:"4px"}}>Sélectionne un ou plusieurs critères ci-dessus pour voir le détail (ex. Lieu + Âge pour un tableau croisé).</div>;
                } else if(dims.length===1) {
                  // Liste simple avec barre de proportion
                  const dim = dims[0];
                  const grouped = {};
                  lotsFiltre.forEach(l=>{
                    const key = dimVal(dim,l);
                    grouped[key] = (grouped[key]||0) + (parseInt(l.qteActuelle)||0);
                  });
                  const keysTriees = sortVals(dim, Object.keys(grouped));
                  content = (
                    <div style={{display:"grid",gap:"6px",maxHeight:"340px",overflowY:"auto"}}>
                      {keysTriees.map(k=>{
                        const qte = grouped[k];
                        const pct = totalGeneral>0 ? Math.round(qte/totalGeneral*100) : 0;
                        return (
                          <div key={k}>
                            <div style={{display:"flex",justifyContent:"space-between",fontSize:"12px",marginBottom:"2px"}}>
                              <span style={{color:"#6a5838"}}>{k}</span>
                              <span style={{fontWeight:600,color:"#8B7355",fontFamily:"monospace"}}>{qte.toLocaleString("fr-FR")} btl <span style={{color:"#c4b494",fontWeight:400}}>({pct}%)</span></span>
                            </div>
                            <div style={{height:"6px",background:"#ede5d4",borderRadius:"3px",overflow:"hidden"}}>
                              <div style={{height:"100%",width:pct+"%",background:barColor,borderRadius:"3px"}}/>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                } else {
                  // Tableau croise sur les 2 premiers criteres selectionnes (lignes x colonnes)
                  const [rowDim, colDim] = dims;
                  const matrix = {};
                  const rowSet = new Set(), colSet = new Set();
                  lotsFiltre.forEach(l=>{
                    const rk = dimVal(rowDim,l), ck = dimVal(colDim,l);
                    rowSet.add(rk); colSet.add(ck);
                    matrix[rk] = matrix[rk]||{};
                    matrix[rk][ck] = (matrix[rk][ck]||0) + (parseInt(l.qteActuelle)||0);
                  });
                  const rows = sortVals(rowDim, [...rowSet]);
                  const cols = sortVals(colDim, [...colSet]);
                  const rowTotal = (rk) => cols.reduce((s,ck)=>s+((matrix[rk]||{})[ck]||0),0);
                  const colTotal = (ck) => rows.reduce((s,rk)=>s+((matrix[rk]||{})[ck]||0),0);
                  content = (
                    <div style={{overflowX:"auto"}}>
                      <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                        <thead>
                          <tr style={{borderBottom:"1.5px solid #d4c4a0"}}>
                            <th style={{textAlign:"left",padding:"6px 10px",color:"#7a6840",fontWeight:600}}>{DIM_LABELS[rowDim]} \ {DIM_LABELS[colDim]}</th>
                            {cols.map(ck=><th key={ck} style={{textAlign:"right",padding:"6px 10px",color:"#7a6840",fontWeight:600}}>{ck}</th>)}
                            <th style={{textAlign:"right",padding:"6px 10px",color:"#2C3E50",fontWeight:700}}>Total</th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.map((rk,i)=>(
                            <tr key={rk} style={{borderBottom:"0.5px solid #ede5d4",background:i%2===0?"#fffbf5":"#ffffff"}}>
                              <td style={{padding:"6px 10px",color:"#6a5838",fontWeight:500}}>{rk}</td>
                              {cols.map(ck=>{
                                const v = (matrix[rk]||{})[ck]||0;
                                return <td key={ck} style={{textAlign:"right",padding:"6px 10px",color:v>0?"#8B7355":"#d4c4a0",fontFamily:"monospace"}}>{v>0?v.toLocaleString("fr-FR"):"-"}</td>;
                              })}
                              <td style={{textAlign:"right",padding:"6px 10px",fontWeight:600,color:"#2C3E50",fontFamily:"monospace"}}>{rowTotal(rk).toLocaleString("fr-FR")}</td>
                            </tr>
                          ))}
                          <tr style={{borderTop:"1.5px solid #d4c4a0"}}>
                            <td style={{padding:"6px 10px",fontWeight:700,color:"#2C3E50"}}>Total</td>
                            {cols.map(ck=><td key={ck} style={{textAlign:"right",padding:"6px 10px",fontWeight:600,color:"#2C3E50",fontFamily:"monospace"}}>{colTotal(ck).toLocaleString("fr-FR")}</td>)}
                            <td style={{textAlign:"right",padding:"6px 10px",fontWeight:700,color:"#2C3E50",fontFamily:"monospace"}}>{totalGeneral.toLocaleString("fr-FR")}</td>
                          </tr>
                        </tbody>
                      </table>
                      {dims.length>2 && <div style={{fontSize:"10px",color:"#9a8870",marginTop:"6px"}}>Le 3e critère ({DIM_LABELS[dims[2]]}) n'est pas affiché dans ce tableau croisé (limité à 2 axes) — désélectionne-le ou remplace-le pour changer les axes.</div>}
                    </div>
                  );
                }

                return (
                  <div style={{...s.card,padding:"16px 20px",marginTop:"16px"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:showTotauxDetail?"12px":"0",flexWrap:"wrap",gap:"8px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Totaux ({lotsFiltre.length} lot{lotsFiltre.length>1?"s":""} — filtres appliqués)</div>
                      <button style={{...s.ghostSm,fontSize:"11px"}} onClick={()=>setShowTotauxDetail(v=>!v)}>{showTotauxDetail?"Masquer le détail":"Voir le détail"}</button>
                    </div>
                    {showTotauxDetail && (
                      <>
                        <div style={{display:"flex",gap:"6px",flexWrap:"wrap",marginBottom:"12px"}}>
                          {[["cuvee","Cuvée"],["lieu","Lieu"],["age","Âge"]].map(([val,lbl])=>(
                            <button key={val} onClick={()=>setGroupByStock(prev=>prev.includes(val)?prev.filter(x=>x!==val):[...prev,val])}
                              style={{padding:"4px 10px",borderRadius:"5px",border:`0.5px solid ${groupByStock.includes(val)?"#8B7355":"#d4c4a0"}`,background:groupByStock.includes(val)?"#F0EDE8":"transparent",color:groupByStock.includes(val)?"#8B7355":"#9a8870",fontSize:"11px",cursor:"pointer",fontWeight:groupByStock.includes(val)?600:400}}>
                              {groupByStock.includes(val)?"✓ ":""}{lbl}
                            </button>
                          ))}
                        </div>
                        {content}
                      </>
                    )}
                    <div style={{display:"flex",justifyContent:"space-between",padding:"8px 10px",marginTop:showTotauxDetail?"10px":"0",borderTop:showTotauxDetail?"1px solid #d4c4a0":"none",fontSize:"13px"}}>
                      <span style={{fontWeight:500,color:"#2C3E50"}}>Total général</span>
                      <span style={{fontWeight:700,color:"#2C3E50",fontFamily:"monospace"}}>{totalGeneral.toLocaleString("fr-FR")} btl</span>
                    </div>
                  </div>
                );
              })()}

              {/* Encart coiffes */}
              {(()=>{
                const calcStock = (type) => coiffesStock.filter(c=>c.type===type||(type==="Export"&&c.type==="Export Magnum")).reduce((s,c)=>s+(c.operation==="achat"?parseInt(c.qte)||0:-(parseInt(c.qte)||0)),0);
                const stockCRD = calcStock("CRD");
                const stockCRDMag = calcStock("CRD Magnum");
                const stockCRDJer = calcStock("CRD Jeroboam");
                const stockExport = calcStock("Export");
                const stockExpJer = calcStock("Export Jeroboam");
                const stockVignetteCRD = calcStock("Vignette CRD Coteaux");
                const stockNeutre50 = calcStock("Neutre 50cl");
                const stockNeutre3L = calcStock("Neutre 3L");
                return (
                  <div style={{...s.card,padding:"16px 20px",marginTop:"16px",marginBottom:"16px"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Stock coiffes</div>
                      <button style={s.btnSm} onClick={()=>setShowCoiffesForm(true)}>+ Achat coiffes</button>
                    </div>
                    <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:"8px"}}>
                      {[["CRD 75cl",stockCRD,"#6a2d8a"],["CRD Mag",stockCRDMag,"#6a2d8a"],["CRD Jer",stockCRDJer,"#6a2d8a"],
                        ["Export 75cl/Mag",stockExport,"#8a2d6a"],["Export Jer",stockExpJer,"#8a2d6a"],
                        ["Vignette CRD Coteaux",stockVignetteCRD,"#2d6a5c"],
                        ["Neutre 50cl (Ratafia)",stockNeutre50,"#5c2a08"],["Neutre 3L (Ratafia)",stockNeutre3L,"#5c2a08"]
                      ].filter(([,q])=>q>0||true).map(([lbl,q,col])=>(
                        <div key={lbl} style={{padding:"8px",background:q<50?"#fde8e8":"#f0fff4",borderRadius:"6px",textAlign:"center"}}>
                          <div style={{fontSize:"10px",color:col,fontWeight:500,marginBottom:"2px"}}>{lbl}</div>
                          <div style={{fontSize:"18px",fontWeight:600,color:q<50?"#cc2222":"#1a7a40"}}>{q}</div>
                        </div>
                      ))}
                    </div>
                    {coiffesStock.length>0&&(
                      <div style={{marginTop:"12px",borderTop:"0.5px solid #ede5d4",paddingTop:"10px"}}>
                        <div style={{fontSize:"11px",color:"#9a8870",marginBottom:"6px",cursor:"pointer",display:"flex",justifyContent:"space-between"}} onClick={()=>setShowHistCoiffes(p=>!p)}>Dernieres operations {showHistCoiffes?"▲":"▼"}</div>
                        {showHistCoiffes&&[...coiffesStock].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,5).map(c=>(
                          <div key={c.id} style={{display:"flex",justifyContent:"space-between",fontSize:"11px",padding:"3px 0",borderBottom:"0.5px solid #f5f0e8"}}>
                            <span style={{color:"#9a8870"}}>{fmt(c.date)}</span>
                            <span style={{color:c.type==="CRD"?"#6a2d8a":"#8a2d6a",fontWeight:500}}>{c.type}</span>
                            <span style={{color:c.operation==="achat"?"#1a7a40":"#cc2222"}}>{c.operation==="achat"?"+":"-"}{c.qte}</span>
                            <button style={{...s.ghostSm,fontSize:"9px",color:"#cc2222",borderColor:"#f0b4b4",padding:"1px 4px"}} onClick={()=>{if(window.confirm("Supprimer ?")){setCoiffesStock(prev=>prev.filter(x=>x.id!==c.id));fbDelete("coiffes",c.id);}}}>x</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Historique sorties */}
              {clotures.filter(c=>c.type==="sortie").length>0&&(
                <div style={{...s.card,padding:"16px 20px",marginTop:"16px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"12px",cursor:"pointer"}} onClick={()=>setShowHistSorties(p=>!p)}>
                    <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50"}}>Historique des sorties {showHistSorties?"▲":"▼"}</div>
                    <div style={{display:"flex",gap:"6px"}}>
                      {[...new Set(clotures.filter(c=>c.type==="sortie").map(c=>c.date.slice(0,7)))].sort().map(mois=>(
                        <button key={mois} style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}}
                          onClick={()=>{if(window.confirm("Archiver et supprimer toutes les sorties de "+mois+" ?")){
                            const toDelete = clotures.filter(c=>c.type==="sortie"&&c.date.slice(0,7)===mois);
                            toDelete.forEach(c=>fbDelete("clotures",c.id));
                            setClotures(prev=>prev.filter(c=>!(c.type==="sortie"&&c.date.slice(0,7)===mois)));
                          }}}>Archiver {mois}</button>
                      ))}
                    </div>
                  </div>
                  {(()=>{
                    const sorties = clotures.filter(c=>c.type==="sortie");
                    const tots = {};
                    sorties.forEach(c=>{
                      const k = (c.statut||"Vente")+"|"+(c.format||"75cl");
                      tots[k] = (tots[k]||0) + (parseInt(c.qte)||0);
                    });
                    const totCRD75 = sorties.filter(c=>c.statut==="Habille CRD"&&c.format==="75cl").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totCRDMag = sorties.filter(c=>c.statut==="Habille CRD"&&c.format==="Magnum").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totCRDJer = sorties.filter(c=>c.statut==="Habille CRD"&&c.format==="Jeroboam").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totExp75 = sorties.filter(c=>c.statut==="Habille Export"&&c.format==="75cl").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totExpMag = sorties.filter(c=>c.statut==="Habille Export"&&c.format==="Magnum").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    const totExpJer = sorties.filter(c=>c.statut==="Habille Export"&&c.format==="Jeroboam").reduce((s,c)=>s+(parseInt(c.qte)||0),0);
                    return (
                      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px",marginBottom:"14px",padding:"10px",background:"#F0EDE8",borderRadius:"6px"}}>
                        {totCRD75+totCRDMag+totCRDJer>0&&<div>
                          <div style={{fontSize:"11px",fontWeight:500,color:"#6a2d8a",marginBottom:"4px"}}>CRD</div>
                          {totCRD75>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>75cl : <strong>{totCRD75}</strong> btl</div>}
                          {totCRDMag>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Magnum : <strong>{totCRDMag}</strong></div>}
                          {totCRDJer>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Jeroboam : <strong>{totCRDJer}</strong></div>}
                        </div>}
                        {totExp75+totExpMag+totExpJer>0&&<div>
                          <div style={{fontSize:"11px",fontWeight:500,color:"#8a2d6a",marginBottom:"4px"}}>Export</div>
                          {totExp75>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>75cl : <strong>{totExp75}</strong> btl</div>}
                          {totExpMag>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Magnum : <strong>{totExpMag}</strong></div>}
                          {totExpJer>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>Jeroboam : <strong>{totExpJer}</strong></div>}
                        </div>}
                      </div>
                    );
                  })()}
                  {showHistSorties&&clotures.filter(c=>c.type==="sortie").sort((a,b)=>b.date.localeCompare(a.date)).map(c=>(
                    <div key={c.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:"0.5px solid #ede5d4",fontSize:"12px"}}>
                      <div>
                        <span style={{fontWeight:500,color:"#1a1205"}}>{fmt(c.date)}</span>
                        <span style={{color:"#6a5838",marginLeft:"8px"}}>{c.cuvee}</span>
                        <span style={{color:"#8B7355",fontFamily:"monospace",marginLeft:"8px",fontWeight:500}}>{c.qte} {c.format==="Magnum"?"Magnums":c.format==="Jeroboam"?"Jeroboams":"btl"} sorties</span>
                        {c.notes&&<span style={{color:"#9a8870",marginLeft:"8px",fontStyle:"italic"}}>{c.notes}</span>}
                      </div>
                      <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>{ if(!window.confirm("Annuler cette sortie ?")) return; const lot=stockBouteilles.find(x=>x.id===c.lotId); if(lot){const upd={...lot,qteActuelle:(lot.qteActuelle||0)+(parseInt(c.qte)||0)};setStockBouteilles(p=>p.map(x=>x.id===lot.id?upd:x));fbSave("stockBouteilles",lot.id,upd);} setClotures(p=>p.filter(x=>x.id!==c.id));fbDelete("clotures",c.id); }}>Annuler</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}

        {/* -- TIRAGES -- */}
        {false&&view==="tirages" && (
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontSize:"13px",color:"#7a6840"}}>{tirages.length} tirage(s) enregistré(s)</div>
              <button style={s.btn} onClick={()=>{setTirageForm(TIRAGE_EMPTY);setEditingTirage(null);setShowTirageForm(true);}}>
                + Nouveau tirage
              </button>
            </div>

            {tirages.length===0 && (
              <div style={{...s.card,textAlign:"center",padding:"40px",color:"#9a8870"}}>
                <div style={{fontSize:"32px",marginBottom:"12px"}}>Aucun tirage enregistré</div>
                <div style={{fontSize:"13px",marginBottom:"16px"}}>Créez votre premier tirage pour commencer le suivi.</div>
                <button style={s.btn} onClick={()=>{setTirageForm(TIRAGE_EMPTY);setEditingTirage(null);setShowTirageForm(true);}}>+ Nouveau tirage</button>
              </div>
            )}

            <div style={{display:"grid",gap:"14px"}}>
              {[...tirages].sort((a,b)=>new Date(b.date)-new Date(a.date)).map(t=>(
                <div key={t.id} style={{...s.card,borderLeft:"3px solid #533AB7"}}>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr",gap:"16px"}}>
                    {/* Identite */}
                    <div>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"16px",fontWeight:500,color:"#2C3E50",marginBottom:"2px"}}>{t.cuvee}{t.isBio&&<span style={{marginLeft:"8px",fontSize:"11px",background:"#2d6a00",color:"#fff",borderRadius:"4px",padding:"2px 7px",fontWeight:600}}>🌿 BIO</span>}</div>
                      <div style={{fontSize:"12px",color:"#9a8870",marginBottom:"8px"}}>{t.date} - {t.operateur}</div>
                      {t.millesime&&<div style={{fontSize:"11px",color:"#6a5838"}}>Millésime : <strong>{t.millesime}</strong></div>}
                      {t.futsSources?.length>0&&(
                        <div style={{fontSize:"11px",color:"#6a5838",marginTop:"3px"}}>
                          Futs : {t.futsSources.join(", ")}
                        </div>
                      )}
                      {t.cuveSourceId&&(
                        <div style={{fontSize:"11px",color:"#6a5838",marginTop:"3px"}}>
                          Cuve source : {cuvesCuverie.find(c=>c.id===t.cuveSourceId)?.nom||t.cuveSourceId}
                        </div>
                      )}
                    </div>

                    {/* Volumes assembles */}
                    <div style={{borderLeft:"0.5px solid #d4c4a0",paddingLeft:"14px"}}>
                      <div style={s.lbl}>Volume assemblé</div>
                      <div style={{fontSize:"20px",fontWeight:500,color:"#533AB7"}}>{t.volAssemble?.toFixed(1)} L</div>
                      <div style={{fontSize:"11px",color:"#9a8870",marginTop:"4px"}}>
                        Vin : {t.volumeTotal||0} L
                      </div>
                      {t.volLevain>0&&(
                        <div style={{fontSize:"11px",color:"#9a8870"}}>
                          Levain : {t.volLevain?.toFixed(1)} L
                        </div>
                      )}
                    </div>

                    {/* Levain */}
                    <div style={{borderLeft:"0.5px solid #d4c4a0",paddingLeft:"14px"}}>
                      <div style={s.lbl}>Levain</div>
                      {t.levainLevureNom ? (
                        <div>
                          <div style={{fontSize:"13px",fontWeight:500,color:"#1a1205",marginBottom:"3px"}}>{t.levainLevureNom}</div>
                          {t.levainLot&&<div style={{display:"inline-flex",alignItems:"center",background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"1px 7px",fontSize:"10px",color:"#2C3E50",fontFamily:"monospace",marginBottom:"4px"}}>Lot: {t.levainLot}</div>}
                          <div style={{fontSize:"11px",color:"#9a8870"}}>
                            Eau: {t.levainEau||0}L · Vin: {t.levainVin||0}L · Lev: {t.levainLevure||0}L
                          </div>
                        </div>
                      ) : <div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Pas de levain</div>}
                    </div>

                    {/* Bouteilles */}
                    <div style={{borderLeft:"0.5px solid #d4c4a0",paddingLeft:"14px"}}>
                      <div style={s.lbl}>Mise en bouteilles</div>
                      <div style={{fontSize:"20px",fontWeight:500,color:"#1a7a40"}}>{t.volBouteilles?.toFixed(1)} L</div>
                      <div style={{marginTop:"6px",display:"flex",flexDirection:"column",gap:"3px"}}>
                        {(parseFloat(t.qte75)||0)>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>
                          <span style={{display:"inline-block",width:"18px",height:"18px",background:"#d4edc0",borderRadius:"3px",textAlign:"center",lineHeight:"18px",fontSize:"10px",marginRight:"5px",color:"#2d6a00",fontFamily:"monospace"}}>{t.typeProduit==="ratafia"?50:75}</span>
                          {t.qte75} bouteilles = {((parseFloat(t.qte75)||0)*(t.typeProduit==="ratafia"?0.5:0.75)).toFixed(0)}L
                        </div>}
                        {(parseFloat(t.qteMagnum)||0)>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>
                          <span style={{display:"inline-block",width:"18px",height:"18px",background:"#E8E0D0",borderRadius:"3px",textAlign:"center",lineHeight:"18px",fontSize:"10px",marginRight:"5px",color:"#2C3E50",fontFamily:"monospace"}}>M</span>
                          {t.qteMagnum} magnums = {((parseFloat(t.qteMagnum)||0)*1.5).toFixed(0)}L
                        </div>}
                        {(parseFloat(t.qteJeroboam)||0)>0&&<div style={{fontSize:"11px",color:"#6a5838"}}>
                          <span style={{display:"inline-block",width:"18px",height:"18px",background:"#fdd0d0",borderRadius:"3px",textAlign:"center",lineHeight:"18px",fontSize:"10px",marginRight:"5px",color:"#8B0000",fontFamily:"monospace"}}>J</span>
                          {t.qteJeroboam} jeroboams = {((parseFloat(t.qteJeroboam)||0)*3.0).toFixed(0)}L
                        </div>}
                      </div>
                    </div>
                  </div>
                  {(t.cuveDestId||t.nouvelleCuveId)&&(
                    <div style={{marginTop:"10px",paddingTop:"10px",borderTop:"0.5px solid #ede5d4",display:"flex",alignItems:"center",gap:"8px",fontSize:"12px"}}>
                      <span style={{color:"#9a8870"}}>Stocke dans :</span>
                      <span style={{background:"#eeedfe",color:"#533AB7",border:"0.5px solid #534ab744",borderRadius:"4px",padding:"2px 10px",fontFamily:"monospace",fontWeight:500}}>
                        {t.cuveDestId || t.nouvelleCuveId}
                      </span>
                      <span style={{color:"#9a8870",fontSize:"11px"}}>{t.volAssemble?.toFixed(1)} L</span>
                    </div>
                  )}
                  {t.notes&&<div style={{marginTop:"12px",paddingTop:"10px",borderTop:"0.5px solid #ede5d4",fontSize:"12px",color:"#6a5838",fontStyle:"italic"}}>{t.notes}</div>}
                  <div style={{marginTop:"10px",display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #ede5d4",paddingTop:"10px"}}>
                    <button style={{background:"#F0EDE8",color:"#2C3E50",border:"0.5px solid #d4c4a0",borderRadius:"4px",padding:"4px 12px",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}
                      onClick={()=>openEditTirage(t)}>
                      Modifier
                    </button>
                    <button style={{background:"#fce8e8",color:"#cc2222",border:"0.5px solid #f0b4b4",borderRadius:"4px",padding:"4px 12px",fontSize:"11px",cursor:"pointer",fontFamily:"monospace"}}
                      onClick={()=>{
  if(!window.confirm("Supprimer ce tirage et restituer les volumes ?")) return;
  // Restituer volumes aux futs sources (ancien systeme)
  const updFuts = tonneaux.map(fut=>{
    const vol = parseFloat(t.futsSourcesVolumes?.[fut.id])||0;
    if(vol>0) {
      const newVol = (fut.contenuActuel||0)+vol;
      const updated = {...fut, contenuActuel:newVol, statut:"actif"};
      saveTonneau(updated); return updated;
    }
    return fut;
  });
  setTonneaux(updFuts);
  // Restituer volume a la cuve source (cuverie)
  if(t.cuveSourceId) {
    const volHL = (parseFloat(t.volumeTotal)||0)/100;
    setCuvesCuverie(prev=>prev.map(c=>{
      if(c.id===t.cuveSourceId) {
        const updated = {...c, contenuActuelHL:String(Math.round(((parseFloat(c.contenuActuelHL)||0)+volHL)*100)/100)};
        fbSave("cuvesCuverie",c.id,updated); return updated;
      }
      return c;
    }));
  }
  setTirages(prev=>prev.filter(tr=>tr.id!==t.id));
  deleteTirageFb(t.id);
}}>
                      Supprimer
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}


        {/* -- MOUVEMENTS -- */}
        {view==="mouvements"&&(
          <div>
            {/* Onglets campagnes */}
            {(()=>{
              const annees = [...new Set(mouvements.map(m=>m.date?.slice(0,4)||"?"))].sort().reverse();
              return (
                <div style={{display:"flex",gap:"0",marginBottom:"20px",borderBottom:"1px solid #d4c4a0",flexWrap:"wrap"}}>
                  {annees.map(a=>(
                    <div key={a} style={{display:"flex",alignItems:"center"}}>
                      <button onClick={()=>setFilterMvtAnnee(a)} style={{padding:"8px 12px",border:"none",borderBottom:filterMvtAnnee===a?"2px solid #b8860b":"2px solid transparent",background:"transparent",color:filterMvtAnnee===a?"#2C3E50":"#9a8870",fontWeight:filterMvtAnnee===a?500:400,fontSize:"13px",cursor:"pointer",fontFamily:"Georgia,serif"}}>
                        {a} <span style={{fontSize:"10px",color:"#9a8870"}}>({mouvements.filter(m=>m.date?.slice(0,4)===a).length})</span>
                        {isMvtCampagneClosed(a)&&<span style={{fontSize:"9px",color:"#cc2222",marginLeft:"4px"}}>🔒</span>}
                      </button>
                    </div>
                  ))}
                </div>
              );
            })()}
            {/* Filtres */}
            <div style={{display:"flex",gap:"10px",marginBottom:"18px",alignItems:"center",flexWrap:"wrap"}}>
              <button style={s.btn} onClick={()=>setShowMvtForm(true)}>+ Ajouter un mouvement</button>
              {mouvements.some(estMvtGroupeAncien)&&(
                <button style={{...s.ghostSm,borderColor:"#c47800",color:"#7a5200",background:"#fbe8c8"}} title="Anciens mouvements enregistrés avec tous les fûts ensemble"
                  onClick={separerAnciensMvtsGroupes}>
                  Découper {mouvements.filter(estMvtGroupeAncien).length} ancien(s) mouvement(s) groupé(s) par fût
                </button>
              )}
              <input style={{...s.inp,maxWidth:"180px"}} placeholder="N° fût..." value={filterFut} onChange={e=>setFilterFut(e.target.value)}/>
              <select style={{...s.sel,maxWidth:"160px"}} value={filterMvtType} onChange={e=>setFilterMvtType(e.target.value)}>
                <option value="">Tous les types</option>
                {TYPES_MOUVEMENT.map(t=><option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
              <select style={{...s.sel,maxWidth:"160px"}} value={filterOp} onChange={e=>setFilterOp(e.target.value)}>
                <option value="">Tous opérateurs</option>
                {degustateurs.map(d=><option key={d.nom} value={d.nom}>{d.nom}{!d.actif?" (absent)":""}</option>)}
              </select>
              {!isMvtCampagneClosed(filterMvtAnnee)
                ? <button style={{...s.ghostSm,fontSize:"10px",color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>cloturerMvtCampagne(filterMvtAnnee)}>Clôturer</button>
                : <button style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>rouvrirMvtCampagne(filterMvtAnnee)}>Rouvrir</button>
              }
              <button style={{...s.ghostSm,fontSize:"10px",color:"#2d6a00",borderColor:"#7ab848"}} onClick={()=>exportMouvementsCSV(filterMvtAnnee)}>↓ CSV</button>
              <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>exportMouvementsPDF(filterMvtAnnee)}>↓ PDF</button>
              <span style={{color:"#8a7248",fontSize:"11px",marginLeft:"auto"}}>{filteredMouvements.length} mouvements</span>
            </div>
            <div style={s.card}>
              {filteredMouvements.length===0&&<div style={{color:"#8a7248",fontSize:"13px"}}>Aucun mouvement pour cette campagne.</div>}
              {(()=>{
                // Les mouvements d'un même groupe (même opération sur plusieurs fûts) sont affichés sur une seule ligne dépliable
                const vus = new Set(); const items = [];
                filteredMouvements.forEach(m=>{
                  if(!m.groupeId){ items.push({m}); return; }
                  if(vus.has(m.groupeId)) return; vus.add(m.groupeId);
                  items.push({groupe:filteredMouvements.filter(x=>x.groupeId===m.groupeId)});
                });
                return items.map(it=>{
                  if(it.m) return <MvtRow key={it.m.id} m={it.m}/>;
                  const g = it.groupe, m0 = g[0], ouvert = mvtGroupesOuverts.includes(m0.groupeId);
                  const volTot = g.reduce((x,m)=>x+(parseFloat(m.volumeFut)||0),0);
                  const clos = isMvtCampagneClosed(m0.date?.slice(0,4));
                  return (
                    <div key={m0.groupeId} style={{borderBottom:"1px solid #d0c4a0"}}>
                      <div style={{padding:"10px 4px",display:"grid",gridTemplateColumns:"120px 1fr 1fr 70px 70px",gap:"10px",fontSize:"12px",alignItems:"start"}}>
                        <div>
                          <div style={{...s.tag(typeColor(m0.type)),marginBottom:"4px"}}>{typeLabel(m0.type)}</div>
                          <div style={{color:"#8a7248",fontSize:"10px",marginTop:"3px"}}>{fmtDate(m0.timestamp)}</div>
                        </div>
                        <div>
                          <div><span style={{color:"#8a7248",marginRight:"4px"}}>Sur :</span><strong style={{color:"#2C3E50"}}>{g.length} fûts</strong>{volTot>0&&<span style={{color:"#6a5838"}}> · {Math.round(volTot).toLocaleString("fr-FR")} L de vin</span>}</div>
                          {m0.produit&&<div style={{color:"#6a5838",marginTop:"2px"}}>{m0.produit}{m0.dosage&&` - ${m0.dosage}`}{m0.numeroLot&&<span style={{marginLeft:"6px",fontSize:"10px",background:"#F0EDE8",border:"1px solid #d4c4a0",borderRadius:"3px",padding:"0 5px",fontFamily:"monospace"}}>Lot {m0.numeroLot}</span>}</div>}
                          {m0.type==="ajout_produit"&&m0.dosage&&volTot>0&&quantiteProduitPourVolume(m0.dosage,volTot)&&<div style={{color:"#2d6a00",marginTop:"2px"}}>Quantité totale de produit : <strong>{quantiteProduitPourVolume(m0.dosage,volTot)}</strong></div>}
                          <button type="button" style={{...s.ghostSm,fontSize:"10px",marginTop:"5px"}} onClick={()=>setMvtGroupesOuverts(v=>ouvert?v.filter(x=>x!==m0.groupeId):[...v,m0.groupeId])}>{ouvert?"▲ Masquer le détail par fût":"▼ Voir le détail par fût"}</button>
                        </div>
                        <div style={{color:"#6a5838",fontStyle:"italic",fontSize:"11px"}}>{m0.notes}</div>
                        <div style={{color:"#8a7248",fontSize:"11px"}}>{m0.operateur}</div>
                        <div style={{textAlign:"right"}}>
                          {!clos ? <button title="Supprimer sur tous les fûts" onClick={()=>supprimerGroupeMvt(m0.groupeId)}
                            style={{background:"#fce8e8",color:"#cc2222",border:"1px solid #f0b4b4",borderRadius:"4px",padding:"4px 7px",fontSize:"10px",cursor:"pointer",fontFamily:"monospace",fontWeight:600,whiteSpace:"nowrap"}}>Supprimer tout</button>
                            : <span style={{fontSize:"9px",color:"#9a8870",fontStyle:"italic"}}>Clôturé</span>}
                        </div>
                      </div>
                      {ouvert&&<div style={{background:"#faf7f0",borderLeft:"3px solid #d4c4a0",marginLeft:"8px",paddingLeft:"8px"}}>{g.map(m=><MvtRow key={m.id} m={m}/>)}</div>}
                    </div>
                  );
                });
              })()}
            </div>
            {renderFacturesOeno("mouvements", filterMvtAnnee, isMvtCampagneClosed(filterMvtAnnee))}
          </div>
        )}
      </div>

      {/* == MODAL DIVISION FUT == */}
      {showDivisionForm && divisionFut && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"420px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Diviser le volume — {divisionFut.id}</div>
              <button style={s.ghost} onClick={()=>setShowDivisionForm(false)}>x</button>
            </div>
            <div style={{fontSize:"12px",color:"#9a8870",marginBottom:"16px"}}>
              Contenu actuel : <strong>{divisionFut.contenuActuel} L</strong>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div>
                  <span style={s.lbl}>Volume AOC tirable (L)</span>
                  <input type="number" step="0.1" style={s.inp} placeholder="0"
                    value={divisionForm.volAOC}
                    onChange={e=>{
                      const aoc = parseFloat(e.target.value)||0;
                      const ri = Math.max(0,(divisionFut.contenuActuel||0)-aoc);
                      setDivisionForm({volAOC:e.target.value, volRI:ri});
                    }}/>
                </div>
                <div>
                  <span style={s.lbl}>Volume RI (L)</span>
                  <input type="number" step="0.1" style={s.inp} placeholder="0"
                    value={divisionForm.volRI}
                    onChange={e=>{
                      const ri = parseFloat(e.target.value)||0;
                      const aoc = Math.max(0,(divisionFut.contenuActuel||0)-ri);
                      setDivisionForm({volRI:e.target.value, volAOC:aoc});
                    }}/>
                </div>
              </div>
              {(()=>{
                const total = (parseFloat(divisionForm.volAOC)||0)+(parseFloat(divisionForm.volRI)||0);
                const ok = Math.abs(total-(divisionFut.contenuActuel||0))<0.01;
                return (
                  <div style={{padding:"8px 12px",borderRadius:"6px",background:ok?"#d4f0dd":"#fde8e8",fontSize:"12px",color:ok?"#1a7a40":"#cc2222"}}>
                    Total : {total.toFixed(1)} L {ok?"✓ correct":`≠ ${divisionFut.contenuActuel} L`}
                  </div>
                );
              })()}
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowDivisionForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  const aoc = parseFloat(divisionForm.volAOC)||0;
                  const ri = parseFloat(divisionForm.volRI)||0;
                  const total = aoc+ri;
                  if(Math.abs(total-(divisionFut.contenuActuel||0))>0.1) return alert("Le total doit egaliser le contenu actuel : "+divisionFut.contenuActuel+" L");
                  const updated = {...divisionFut, volumeRI:ri};
                  setTonneaux(prev=>prev.map(t=>t.id===divisionFut.id?updated:t));
                  saveTonneau(updated);
                  setShowDivisionForm(false);
                  alert(`Division enregistree : ${aoc} L AOC + ${ri} L RI`);
                }}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL CUVERIE == */}
      {showCuverieForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"440px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingCuverie?"Modifier la cuve":"Nouvelle cuve de cuverie"}</div>
              <button style={s.ghost} onClick={()=>setShowCuverieForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Nom / ID *</span>
                  <input style={s.inp} placeholder="ex. D1, Cuve-01" value={cuverieForm.nom} onChange={e=>setCuverieForm(f=>({...f,nom:e.target.value}))}/></div>
                <div><span style={s.lbl}>Type</span>
                  <select style={s.sel} value={cuverieForm.type} onChange={e=>setCuverieForm(f=>({...f,type:e.target.value}))}>
                    <option value="debourbage">Debourbage</option>
                    <option value="assemblage">Assemblage</option>
                    <option value="bourbes">Rebêches</option>
                  </select></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Volume total (HL)</span>
                  <input type="number" step="0.1" style={s.inp} placeholder="ex. 50" value={cuverieForm.volumeHL} onChange={e=>setCuverieForm(f=>({...f,volumeHL:e.target.value}))}/></div>
                <div><span style={s.lbl}>Contenu actuel (HL)</span>
                  <input type="number" step="0.1" style={s.inp} placeholder="0" value={cuverieForm.contenuActuelHL} onChange={e=>setCuverieForm(f=>({...f,contenuActuelHL:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>Notes (ex. contenu actuellement stocké)</span>
                <input style={s.inp} placeholder="ex. Fontinette 2025 - en attente tirage" value={cuverieForm.notes||""} onChange={e=>setCuverieForm(f=>({...f,notes:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowCuverieForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!cuverieForm.nom.trim()) return alert("Nom requis.");
                  if(editingCuverie) {
                    const updated = {...editingCuverie,...cuverieForm};
                    setCuvesCuverie(prev=>prev.map(x=>x.id===editingCuverie.id?updated:x));
                    fbSave("cuvesCuverie",editingCuverie.id,updated);
                  } else {
                    const c = {id:"cuverie_"+Date.now(),...cuverieForm,timestamp:new Date().toISOString()};
                    setCuvesCuverie(prev=>[c,...prev]);
                    fbSave("cuvesCuverie",c.id,c);
                  }
                  setShowCuverieForm(false);
                  setEditingCuverie(null);
                  setCuverieForm(CUVERIE_EMPTY);
                }}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL CORRECTION DATE SESSION (DEGUSTATION) == */}
      {showBulkDateForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"420px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Corriger la date d'une session</div>
              <button style={s.ghost} onClick={()=>setShowBulkDateForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div>
                <span style={s.lbl}>Session</span>
                <select style={s.sel} value={bulkDateForm.session} onChange={e=>setBulkDateForm(f=>({...f,session:e.target.value}))}>
                  <option value="">-- Choisir une session --</option>
                  {[...new Set(degustations.map(d=>d.session))].filter(Boolean).sort().map(sess=>(
                    <option key={sess} value={sess}>{sess} ({degustations.filter(d=>d.session===sess).length} notes)</option>
                  ))}
                </select>
              </div>
              <div>
                <span style={s.lbl}>Nouvelle date</span>
                <input type="date" style={s.inp} value={bulkDateForm.date} onChange={e=>setBulkDateForm(f=>({...f,date:e.target.value}))}/>
              </div>
              {bulkDateForm.session&&(
                <div style={{fontSize:"12px",color:"#7a6840",background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"6px",padding:"8px 12px"}}>
                  Cette action va mettre a jour la date sur <strong>{degustations.filter(d=>d.session===bulkDateForm.session).length} note(s)</strong>, tous fûts confondus, pour la session "{bulkDateForm.session}".
                </div>
              )}
              <div style={{display:"flex",gap:"8px",justifyContent:"space-between",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={{...s.ghost,color:"#cc2222",borderColor:"#e8888855"}} disabled={!bulkDateForm.session} onClick={()=>{
                  if(!bulkDateForm.session) return alert("Choisir une session.");
                  const concernees = degustations.filter(d=>d.session===bulkDateForm.session);
                  if(!window.confirm(`Supprimer definitivement les ${concernees.length} note(s) de la session "${bulkDateForm.session}" ? Cette action est irreversible.`)) return;
                  setDegustations(prev=>prev.filter(d=>d.session!==bulkDateForm.session));
                  concernees.forEach(d=>deleteDegustationFb(d.id));
                  alert(`${concernees.length} note(s) supprimee(s).`);
                  setShowBulkDateForm(false);
                }}>Supprimer cette session</button>
                <div style={{display:"flex",gap:"8px"}}>
                  <button style={s.ghost} onClick={()=>setShowBulkDateForm(false)}>Annuler</button>
                  <button style={s.btn} onClick={()=>{
                    if(!bulkDateForm.session) return alert("Choisir une session.");
                    if(!bulkDateForm.date) return alert("Choisir une date.");
                    const concernees = degustations.filter(d=>d.session===bulkDateForm.session);
                    const updated = concernees.map(d=>({...d, date:bulkDateForm.date}));
                    setDegustations(prev=>prev.map(d=>{
                      const u = updated.find(x=>x.id===d.id);
                      return u || d;
                    }));
                    updated.forEach(d=>saveDegustation(d));
                    alert(`${updated.length} note(s) mise(s) a jour avec la date ${bulkDateForm.date.split("-").reverse().join("/")}.`);
                    setShowBulkDateForm(false);
                  }}>Mettre à jour</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL DEGRE RATAFIA == */}
      {showDegreRatafiaForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"380px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Degré alcoolique du Ratafia</div>
              <button style={s.ghost} onClick={()=>setShowDegreRatafiaForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div>
                <span style={s.lbl}>Degré (% vol.)</span>
                <input type="number" step="0.1" style={s.inp} placeholder="ex. 18" value={degreRatafiaForm} onChange={e=>setDegreRatafiaForm(e.target.value)}/>
              </div>
              <div style={{fontSize:"11px",color:"#9a8870"}}>Utilisé pour calculer le volume d'alcool pur (HL AP) affiché sur l'accueil : Volume (HL) × degré ÷ 100.</div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowDegreRatafiaForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!degreRatafiaForm) return alert("Le degré est requis.");
                  const existing = degresRatafia[0];
                  const r = {id:existing?.id||"degre_ratafia", degre:degreRatafiaForm, timestamp:new Date().toISOString()};
                  setDegresRatafia([r]);
                  fbSave("degresRatafia", r.id, r);
                  setShowDegreRatafiaForm(false);
                }}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL RI REQUIS == */}
      {showRiForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"380px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>RI requis</div>
              <button style={s.ghost} onClick={()=>setShowRiForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Campagne</span>
                  <input type="number" style={s.inp} placeholder="2025" value={riForm.annee} onChange={e=>setRiForm(f=>({...f,annee:e.target.value}))}/></div>
                <div><span style={s.lbl}>Volume RI requis (HL)</span>
                  <input type="number" step="0.1" style={s.inp} placeholder="ex. 120" value={riForm.volumeHL} onChange={e=>setRiForm(f=>({...f,volumeHL:e.target.value}))}/></div>
              </div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowRiForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!riForm.annee||!riForm.volumeHL) return alert("Tous les champs sont requis.");
                  const existing = riRequis.find(r=>r.annee===riForm.annee);
                  if(existing) {
                    const updated = {...existing,...riForm,id:existing.id};
                    setRiRequis(prev=>prev.map(r=>r.annee===riForm.annee?updated:r));
                    fbSave("riRequis",updated.id,updated);
                  } else {
                    const r = {id:"ri_"+Date.now(),...riForm,timestamp:new Date().toISOString()};
                    setRiRequis(prev=>[r,...prev]);
                    fbSave("riRequis",r.id,r);
                  }
                  setShowRiForm(false);
                }}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL MOUVEMENT == */}
      {showMvtForm&&(
        <div style={s.modal}>
          <div style={s.modalBox}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"22px"}}>
              <div style={{fontFamily:"'Playfair Display',serif",fontSize:"18px",color:"#8B7355"}}>Nouveau mouvement</div>
              <button style={s.ghost} onClick={()=>setShowMvtForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div>
                <span style={s.lbl}>Type d'opération *</span>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"7px"}}>
                  {TYPES_MOUVEMENT.map(t=>(
                    <div key={t.value} onClick={()=>setMvtForm(f=>({...f,type:t.value}))}
                      style={{padding:"9px 11px",border:`1px solid ${mvtForm.type===t.value?t.color:"#2a2a2c"}`,borderRadius:"5px",cursor:"pointer",background:mvtForm.type===t.value?t.color+"14":"transparent",display:"flex",alignItems:"center",gap:"7px",fontSize:"12px",color:mvtForm.type===t.value?t.color:"#6a5838"}}>
                      <i className={`ti ${t.icon}`} style={{fontSize:"15px"}}/>{t.label}
                    </div>
                  ))}
                </div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Date *</span><input type="datetime-local" style={s.inp} value={mvtForm.date} onChange={e=>setMvtForm(f=>({...f,date:e.target.value}))}/></div>
                <div><span style={s.lbl}>Opérateur *</span>
                  <select style={s.sel} value={mvtForm.operateur} onChange={e=>setMvtForm(f=>({...f,operateur:e.target.value}))}>
                    <option value="">Sélectionner...</option>
                    {degustateurs.map(d=><option key={d.nom}>{d.nom}</option>)}
                  </select>
                </div>
              </div>
              {needsSource&&mvtForm.type==="perte"&&(
                <div>
                  <span style={s.lbl}>Futs/cuves concernes (volumes a deduire)</span>
                  <div style={{maxHeight:"200px",overflowY:"auto",border:"0.5px solid #d4c4a0",borderRadius:"6px",padding:"6px",background:"#fffdf7"}}>
                    {[...tonneaux.filter(t=>t.contenuActuel>0).map(t=>({id:t.id,nom:t.denomination,dispo:t.contenuActuel})),
                      ...cuvesCuverie.filter(c=>(parseFloat(c.contenuActuelHL)||0)>0).map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",dispo:Math.round((parseFloat(c.contenuActuelHL)||0)*100)}))
                    ].map(t=>(
                      <div key={t.id} style={{display:"flex",alignItems:"center",gap:"7px",padding:"3px",fontSize:"12px"}}>
                        <input type="checkbox" checked={mvtForm.futSource.includes(t.id)} onChange={()=>setMvtForm(f=>({...f,futSource:f.futSource.includes(t.id)?f.futSource.filter(x=>x!==t.id):[...f.futSource,t.id]}))}/>
                        <span style={{color:"#8B7355",minWidth:"54px",fontFamily:"monospace"}}>{t.id.replace("cuve_","")}</span>
                        <span style={{color:"#6a5838",flex:1}}>{t.nom}</span>
                        <span style={{color:"#9a8870",fontSize:"10px"}}>{t.dispo}L</span>
                        {mvtForm.futSource.includes(t.id)&&(
                          <input type="number" style={{...s.inp,width:"75px",padding:"2px 6px",fontSize:"11px"}} placeholder="vol L" value={mvtForm.perteVolumes[t.id]||""} onChange={e=>setMvtForm(f=>({...f,perteVolumes:{...f.perteVolumes,[t.id]:e.target.value}}))}/>
                        )}
                      </div>
                    ))}
                  </div>
                  {mvtForm.futSource.length>0&&<div style={{fontSize:"11px",color:"#cc2222",marginTop:"4px"}}>Total perte : {mvtForm.futSource.reduce((s,id)=>s+(parseFloat(mvtForm.perteVolumes[id])||0),0).toLocaleString()} L</div>}
                </div>
              )}
              {mvtForm.type==="ouillage"&&(
                <div style={{display:"grid",gap:"10px"}}>
                  <div>
                    <span style={s.lbl}>Fût/cuve source (fournit le vin) *</span>
                    <select style={s.sel} value={mvtForm.futSource[0]||""} onChange={e=>setMvtForm(f=>({...f,futSource:[e.target.value]}))}>
                      <option value="">Selectionner...</option>
                      {[...tonneaux.filter(t=>t.contenuActuel>0).map(t=>({id:t.id,nom:t.id+" - "+(t.denomination||""),dispo:t.contenuActuel})),
                        ...cuvesCuverie.filter(c=>(parseFloat(c.contenuActuelHL)||0)>0).map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",dispo:Math.round((parseFloat(c.contenuActuelHL)||0)*100)}))
                      ].map(x=><option key={x.id} value={x.id}>{x.nom} ({x.dispo}L)</option>)}
                    </select>
                  </div>
                  <div>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"4px"}}>
                      <span style={s.lbl}>Futs/cuves a oullier</span>
                      <button style={s.ghostSm} onClick={()=>setMvtForm(f=>({...f,ouillageDestFuts:[...(f.ouillageDestFuts||[]),{futId:"",volume:""}]}))}>+ Ajouter</button>
                    </div>
                    {(mvtForm.ouillageDestFuts||[{futId:"",volume:""}]).map((ef,i)=>(
                      <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 80px auto",gap:"6px",marginBottom:"6px",alignItems:"end"}}>
                        <select style={s.sel} value={ef.futId} onChange={e=>setMvtForm(f=>({...f,ouillageDestFuts:f.ouillageDestFuts.map((x,j)=>j===i?{...x,futId:e.target.value}:x)}))}>
                          <option value="">Selectionner...</option>
                          {[...tonneaux.filter(t=>t.id!==mvtForm.futSource[0]).map(t=>({id:t.id,nom:t.id+" - "+(t.denomination||""),info:t.contenuActuel+"L/"+t.volume+"L"})),
                            ...cuvesCuverie.filter(c=>("cuve_"+c.id)!==mvtForm.futSource[0]).map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",info:Math.round((parseFloat(c.contenuActuelHL)||0)*100)+"L/"+Math.round((parseFloat(c.volumeHL)||0)*100)+"L"}))
                          ].map(x=><option key={x.id} value={x.id}>{x.nom} ({x.info})</option>)}
                        </select>
                        <input type="number" style={s.inp} placeholder="L" value={ef.volume} onChange={e=>setMvtForm(f=>({...f,ouillageDestFuts:f.ouillageDestFuts.map((x,j)=>j===i?{...x,volume:e.target.value}:x)}))}/>
                        {i>0&&<button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>setMvtForm(f=>({...f,ouillageDestFuts:f.ouillageDestFuts.filter((_,j)=>j!==i)}))}>x</button>}
                        {i===0&&<div/>}
                      </div>
                    ))}
                    {(mvtForm.ouillageDestFuts||[]).length>0&&(
                      <div style={{fontSize:"11px",color:"#185FA5",marginTop:"4px"}}>
                        Total ouillage : {(mvtForm.ouillageDestFuts||[]).reduce((s,ef)=>s+(parseFloat(ef.volume)||0),0).toLocaleString()} L
                      </div>
                    )}
                  </div>
                </div>
              )}
              {needsSource&&mvtForm.type!=="perte"&&(
                <div>
                  <span style={s.lbl}>Fût/cuve source {mvtForm.type==="assemblage"?"(multi)":""} *</span>
                  <div style={{maxHeight:"220px",overflowY:"auto",border:"1px solid #cfc0a0",borderRadius:"4px",padding:"7px"}}>
                    {[...tonneaux.filter(t=>t.contenuActuel>0).map(t=>({id:t.id,nom:t.denomination,dispo:t.contenuActuel})),
                      ...(mvtForm.type==="assemblage"?[]:cuvesCuverie.filter(c=>(parseFloat(c.contenuActuelHL)||0)>0).map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",dispo:Math.round((parseFloat(c.contenuActuelHL)||0)*100)})))
                    ].map(t=>(
                      <div key={t.id} style={{display:"flex",alignItems:"center",gap:"8px",padding:"4px",fontSize:"12px"}}>
                        <input type={mvtForm.type==="assemblage"?"checkbox":"radio"} name="src" checked={mvtForm.futSource.includes(t.id)}
                          onChange={()=>setMvtForm(f=>({
                            ...f,
                            futSource:mvtForm.type==="assemblage"?(f.futSource.includes(t.id)?f.futSource.filter(x=>x!==t.id):[...f.futSource,t.id]):[t.id],
                            assemblageVolumes:mvtForm.type==="assemblage"?{...f.assemblageVolumes,[t.id]:f.assemblageVolumes[t.id]||t.dispo}:{}
                          }))}/>
                        <span style={{color:"#8B7355",minWidth:"52px"}}>{t.id.replace("cuve_","")}</span>
                        <span style={{color:"#7a6840",flex:1}}>{t.nom}</span>
                        <span style={{color:"#9a8870",fontSize:"10px"}}>{t.dispo}L dispo</span>
                        {mvtForm.type==="assemblage"&&mvtForm.futSource.includes(t.id)&&(
                          <input type="number" style={{...s.inp,width:"80px",padding:"2px 6px",fontSize:"11px"}}
                            placeholder={String(t.dispo)}
                            value={mvtForm.assemblageVolumes[t.id]||""}
                            onChange={e=>setMvtForm(f=>({...f,assemblageVolumes:{...f.assemblageVolumes,[t.id]:e.target.value}}))}/>
                        )}
                        {mvtForm.type!=="assemblage"&&<span style={{color:"#6a5838"}}>{t.dispo}L</span>}
                      </div>
                    ))}
                  </div>
                  {mvtForm.type==="assemblage"&&mvtForm.futSource.length>0&&(
                    <div style={{fontSize:"11px",color:"#2C3E50",marginTop:"4px"}}>
                      Total assemblage : {mvtForm.futSource.reduce((s,id)=>s+(parseFloat(mvtForm.assemblageVolumes[id])||getTonneau(id)?.contenuActuel||0),0).toLocaleString()} L
                    </div>
                  )}
                </div>
              )}
              {needsDest&&(
                <div><span style={s.lbl}>{mvtForm.type==="assemblage"?"Cuve destination (Cuverie)":"Fût/cuve destination"} *</span>
                  <select style={s.sel} value={mvtForm.futDest} onChange={e=>setMvtForm(f=>({...f,futDest:e.target.value}))}>
                    <option value="">Sélectionner...</option>
                    {mvtForm.type==="assemblage"
                      ? cuvesCuverie.filter(c=>c.type!=="bourbes").map(c=><option key={c.id} value={c.id}>{c.nom} - {c.type} (dispo: {Math.max(0,(parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)).toFixed(1)} HL)</option>)
                      : [...tonneaux.filter(t=>!mvtForm.futSource.includes(t.id)).map(t=>({id:t.id,nom:t.id+" - "+(t.denomination||""),info:t.contenuActuel+"L/"+t.volume+"L"})),
                         ...cuvesCuverie.filter(c=>("cuve_"+c.id)!==mvtForm.futSource[0]).map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",info:Math.round((parseFloat(c.contenuActuelHL)||0)*100)+"L/"+Math.round((parseFloat(c.volumeHL)||0)*100)+"L"}))
                        ].map(x=><option key={x.id} value={x.id}>{x.nom} ({x.info})</option>)
                    }
                  </select>
                </div>
              )}
              {needsVol&&<div><span style={s.lbl}>Volume (L)</span><input type="number" style={s.inp} placeholder="ex. 15" value={mvtForm.volume} onChange={e=>setMvtForm(f=>({...f,volume:e.target.value}))}/></div>}
              {mvtForm.type==="ajout_produit"&&(
                <div style={{display:"grid",gap:"12px"}}>
                  <div>
                    {(()=>{
                      const futsPleins = tonneaux.filter(t=>t.statut!=="vide"&&t.contenuActuel>0);
                      // Catégories présentes (Vins clairs 2026, Vins de réserve, RI…), triées : vins clairs les plus récents d'abord
                      const cats = [...new Set(futsPleins.map(t=>t.appellation||""))]
                        .sort((a,b)=>{ const va=a.startsWith("vins_clairs"), vb=b.startsWith("vins_clairs"); if(va!==vb) return va?-1:1; return b.localeCompare(a); });
                      const labelCat = (a) => a ? (getApc(a).label||a) : "Sans appellation";
                      const filtre = filtreAppAjoutProduit;
                      const visibles = futsPleins.filter(t=>filtre===null||(t.appellation||"")===filtre)
                        .sort((a,b)=>String(a.id).localeCompare(String(b.id),"fr",{numeric:true}));
                      const sel = mvtForm.futSource||[];
                      const tousVisiblesCoches = visibles.length>0 && visibles.every(t=>sel.includes(t.id));
                      const volSel = futsPleins.filter(t=>sel.includes(t.id)).reduce((s2,t)=>s2+(parseFloat(t.contenuActuel)||0),0);
                      return (<>
                        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:"8px",flexWrap:"wrap",marginBottom:"6px"}}>
                          <span style={s.lbl}>Tonneaux concernés *</span>
                          <span style={{fontSize:"11px",color:"#2d6a00"}}>{sel.length} sélectionné(s){sel.length?` · ${Math.round(volSel)} L`:""}</span>
                        </div>
                        <div style={{display:"flex",gap:"5px",flexWrap:"wrap",marginBottom:"6px"}}>
                          {[[null,`Tous (${futsPleins.length})`],...cats.map(a=>[a,`${labelCat(a)} (${futsPleins.filter(t=>(t.appellation||"")===a).length})`])].map(([a,lbl])=>{
                            const actif = filtre===a; const apc = a?getApc(a):null;
                            return (
                              <button key={String(a)} type="button" onClick={()=>setFiltreAppAjoutProduit(a)}
                                style={{padding:"3px 9px",borderRadius:"4px",fontSize:"11px",cursor:"pointer",
                                  border:`0.5px solid ${actif?(apc?.color||"#2C3E50"):"#d4c4a0"}`,
                                  background:actif?(apc?.bg&&apc.bg!=="transparent"?apc.bg:"#f5e8cc"):"transparent",
                                  color:actif?(apc?.color||"#2C3E50"):"#9a8870",fontWeight:actif?500:400}}>
                                {lbl}
                              </button>
                            );
                          })}
                        </div>
                        <div style={{display:"flex",gap:"6px",marginBottom:"6px"}}>
                          <button type="button" style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>setMvtForm(f=>({...f,futSource:tousVisiblesCoches
                            ? (f.futSource||[]).filter(id=>!visibles.some(t=>t.id===id))
                            : [...new Set([...(f.futSource||[]),...visibles.map(t=>t.id)])]}))}>
                            {tousVisiblesCoches?"Tout décocher":"Tout cocher"}{filtre!==null?` (${labelCat(filtre)})`:""}
                          </button>
                          {sel.length>0&&<button type="button" style={{...s.ghostSm,fontSize:"10px"}} onClick={()=>setMvtForm(f=>({...f,futSource:[]}))}>Vider la sélection</button>}
                        </div>
                        <div style={{maxHeight:"220px",overflowY:"auto",border:"0.5px solid #d4c4a0",borderRadius:"6px",padding:"6px",background:"#fffdf7"}}>
                          {visibles.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic",padding:"4px"}}>Aucun fût plein dans cette catégorie.</div>}
                          {visibles.map(t=>{ const apc=getApc(t.appellation); return (
                            <label key={t.id} style={{display:"flex",alignItems:"center",gap:"7px",padding:"3px",cursor:"pointer",fontSize:"12px"}}>
                              <input type="checkbox" checked={sel.includes(t.id)}
                                onChange={()=>setMvtForm(f=>({...f,futSource:f.futSource.includes(t.id)?f.futSource.filter(x=>x!==t.id):[...f.futSource,t.id]}))}/>
                              <span style={{color:"#8B7355",minWidth:"54px",fontFamily:"monospace"}}>{t.id}</span>
                              <span style={{color:"#6a5838",flex:1}}>{t.denomination}</span>
                              {filtre===null&&t.appellation&&<span style={{fontSize:"9px",color:apc.color,border:`0.5px solid ${apc.color}55`,borderRadius:"3px",padding:"0 5px",whiteSpace:"nowrap"}}>{labelCat(t.appellation)}</span>}
                              <span style={{color:"#9a8870",fontSize:"10px"}}>{t.contenuActuel}L</span>
                            </label>
                          ); })}
                        </div>
                      </>);
                    })()}
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                    <div><span style={s.lbl}>Produit</span><input style={s.inp} placeholder="SO2, ACT'O..." value={mvtForm.produit} onChange={e=>setMvtForm(f=>({...f,produit:e.target.value}))}/></div>
                    <div><span style={s.lbl}>Dosage</span><input style={s.inp} placeholder="2cl/HL..." value={mvtForm.dosage} onChange={e=>setMvtForm(f=>({...f,dosage:e.target.value}))}/></div>
                  </div>
                  <div>
                    <span style={s.lbl}>Numéro de lot <span style={{color:"#cc2222"}}>*</span></span>
                    <input style={{...s.inp, borderColor: mvtForm.type==="ajout_produit" && !mvtForm.numeroLot ? "#e8a0a0" : undefined}}
                      placeholder="ex. LOT-2025-001 (obligatoire)"
                      value={mvtForm.numeroLot}
                      onChange={e=>setMvtForm(f=>({...f,numeroLot:e.target.value}))}/>
                  </div>
                </div>
              )}
              <div><span style={s.lbl}>Notes</span><textarea style={{...s.inp,height:"64px",resize:"vertical"}} value={mvtForm.notes} onChange={e=>setMvtForm(f=>({...f,notes:e.target.value}))}/></div>
              {mvtForm.type==="mutage"&&(
                <div style={{borderTop:"0.5px solid #d4c4a0",paddingTop:"12px",display:"grid",gap:"10px"}}>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"13px",color:"#8B0000",marginBottom:"4px"}}>Details mutage</div>
                  <div><span style={s.lbl}>Cuve rebêches (source)</span>
                    <select style={s.sel} value={mvtForm.mutageCuveId||""} onChange={e=>setMvtForm(f=>({...f,mutageCuveId:e.target.value}))}>
                      <option value="">Selectionner...</option>
                      {cuvesCuverie.filter(c=>c.type==="bourbes").map(c=><option key={c.id} value={c.id}>{c.nom} ({c.contenuActuelHL||0} HL)</option>)}
                    </select>
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"10px"}}>
                    <div><span style={s.lbl}>Volume rebêches (HL)</span>
                      <input type="number" step="0.1" style={s.inp} placeholder="0" value={mvtForm.mutageBourbesHL||""} onChange={e=>setMvtForm(f=>({...f,mutageBourbesHL:e.target.value}))}/></div>
                    <div><span style={s.lbl}>Volume alcool (HL)</span>
                      <input type="number" step="0.1" style={s.inp} placeholder="0" value={mvtForm.mutageAlcoolHL||""} onChange={e=>setMvtForm(f=>({...f,mutageAlcoolHL:e.target.value}))}/></div>
                  </div>
                  <div><span style={s.lbl}>Degre alcool (%)</span>
                    <input type="number" step="0.1" style={s.inp} placeholder="96" value={mvtForm.mutageDegreAlcool||""} onChange={e=>setMvtForm(f=>({...f,mutageDegreAlcool:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Cuve destination (apres mutage)</span>
                    <select style={s.sel} value={mvtForm.mutageDestId||""} onChange={e=>setMvtForm(f=>({...f,mutageDestId:e.target.value}))}>
                      <option value="">Selectionner...</option>
                      {tonneaux.filter(t=>t.statut==="vide"||(t.contenuActuel||0)<(t.volume||0)).map(t=><option key={t.id} value={t.id}>{t.id}{t.denomination?" - "+t.denomination:""} (dispo: {Math.max(0,(t.volume||0)-(t.contenuActuel||0))}L)</option>)}
                    </select>
                  </div>
                  {mvtForm.mutageBourbesHL&&mvtForm.mutageAlcoolHL&&(
                    <div style={{padding:"8px 12px",background:"#fdd0d0",borderRadius:"6px",fontSize:"12px",color:"#8B0000"}}>
                      Volume total apres mutage : {(parseFloat(mvtForm.mutageBourbesHL)||0)+(parseFloat(mvtForm.mutageAlcoolHL)||0)} HL
                    </div>
                  )}
                </div>
              )}
              {mvtForm.type==="distillerie"&&(
                <div style={{borderTop:"0.5px solid #d4c4a0",paddingTop:"12px",display:"grid",gap:"10px"}}>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"13px",color:"#7a5200",marginBottom:"4px"}}>Details envoi distillerie</div>
                  <div style={{fontSize:"12px",color:"#7a5200",background:"#fff6e0",border:"0.5px solid #e8c888",borderRadius:"4px",padding:"6px 10px"}}>
                    Sort du stock un volume d'excédents (fûts et/ou cuves de la cuverie) envoyé à la distillerie.
                  </div>
                  <div>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"4px"}}>
                      <span style={s.lbl}>Sources (fûts ou cuves)</span>
                      <button style={s.ghostSm} onClick={()=>setMvtForm(f=>({...f,distillerieSources:[...(f.distillerieSources||[{id:"",volume:""}]),{id:"",volume:""}]}))}>+ Ajouter</button>
                    </div>
                    {(mvtForm.distillerieSources||[{id:"",volume:""}]).map((ds,i)=>(
                      <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 100px 24px",gap:"8px",marginBottom:"8px",alignItems:"center"}}>
                        <select style={s.sel} value={ds.id} onChange={e=>setMvtForm(f=>({...f,distillerieSources:f.distillerieSources.map((x,j)=>j===i?{...x,id:e.target.value}:x)}))}>
                          <option value="">Selectionner...</option>
                          {[...tonneaux.filter(t=>(t.contenuActuel||0)>0).map(t=>({id:t.id,nom:t.id+" "+(t.denomination||""),vol:t.contenuActuel||0})),...cuvesCuverie.filter(c=>(parseFloat(c.contenuActuelHL)||0)>0).map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",vol:(parseFloat(c.contenuActuelHL)||0)*100}))].map(x=><option key={x.id} value={x.id}>{x.nom} — {x.vol} L</option>)}
                        </select>
                        <input type="number" style={s.inp} placeholder="Volume L" value={ds.volume} onChange={e=>setMvtForm(f=>({...f,distillerieSources:f.distillerieSources.map((x,j)=>j===i?{...x,volume:e.target.value}:x)}))}/>
                        {i>0&&<button style={{background:"none",border:"none",cursor:"pointer",color:"#cc2222",fontSize:"16px"}} onClick={()=>setMvtForm(f=>({...f,distillerieSources:f.distillerieSources.filter((_,j)=>j!==i)}))}>×</button>}
                      </div>
                    ))}
                    <div style={{fontSize:"12px",color:"#7a5200",fontWeight:500,textAlign:"right"}}>
                      Total envoyé : {(mvtForm.distillerieSources||[]).reduce((s,ds)=>s+(parseFloat(ds.volume)||0),0).toLocaleString()} L
                    </div>
                  </div>
                </div>
              )}
              {mvtForm.type==="entonnage"&&(
                <div style={{borderTop:"0.5px solid #d4c4a0",paddingTop:"12px",display:"grid",gap:"10px"}}>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"13px",color:"#2C3E50",marginBottom:"4px"}}>Details entonnage</div>
                  <div>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"4px"}}>
                      <span style={s.lbl}>Cuves sources (Cuverie)</span>
                      <button style={s.ghostSm} onClick={()=>setMvtForm(f=>({...f,entonnageCuves:[...(f.entonnageCuves||[{cuveId:"",volume:"",vendangeId:""}]),{cuveId:"",volume:"",vendangeId:""}]}))}>+ Ajouter cuve</button>
                    </div>
                    {(mvtForm.entonnageCuves||[{cuveId:"",volume:"",vendangeId:""}]).map((ec,i)=>(
                      <div key={i} style={{background:"#fffdf7",border:"0.5px solid #d4c4a0",borderRadius:"6px",padding:"8px",marginBottom:"8px"}}>
                        <div style={{display:"grid",gridTemplateColumns:"1fr 80px auto",gap:"6px",marginBottom:"6px",alignItems:"end"}}>
                          <select style={s.sel} value={ec.cuveId} onChange={e=>setMvtForm(f=>({...f,entonnageCuves:f.entonnageCuves.map((x,j)=>j===i?{...x,cuveId:e.target.value,vendangeId:""}:x)}))}>
                            <option value="">Cuve source...</option>
                            {cuvesCuverie.filter(c=>(parseFloat(c.contenuActuelHL)||0)>0).map(c=>(
                              <option key={c.id} value={c.id}>{c.nom} ({c.contenuActuelHL||0} HL dispo)</option>
                            ))}
                          </select>
                          <input type="number" step="0.01" style={s.inp} placeholder="HL" value={ec.volume} onChange={e=>setMvtForm(f=>({...f,entonnageCuves:f.entonnageCuves.map((x,j)=>j===i?{...x,volume:e.target.value}:x)}))}/>
                          {i>0&&<button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>setMvtForm(f=>({...f,entonnageCuves:f.entonnageCuves.filter((_,j)=>j!==i)}))}>x</button>}
                          {i===0&&<div/>}
                        </div>
                        {ec.cuveId&&<div>
                          <select style={{...s.sel,fontSize:"11px"}} value={ec.vendangeId} onChange={e=>setMvtForm(f=>({...f,entonnageCuves:f.entonnageCuves.map((x,j)=>j===i?{...x,vendangeId:e.target.value}:x)}))}>
                            <option value="">Vendange associee (Marc)...</option>
                            {vendanges.filter(v=>v.cuveTailleId===ec.cuveId||v.cuveCuveeId===ec.cuveId||v.cuveCuveeBId===ec.cuveId).map(v=>(
                              <option key={v.id} value={v.id}>{fmt(v.date)} - Marc {v.numeroMarc}{v.cuveeCreee?" - "+v.cuveeCreee:""}</option>
                            ))}
                            {vendanges.filter(v=>v.cuveTailleId===ec.cuveId||v.cuveCuveeId===ec.cuveId||v.cuveCuveeBId===ec.cuveId).length===0&&vendanges.map(v=>(
                              <option key={v.id} value={v.id}>{fmt(v.date)} - Marc {v.numeroMarc}{v.cuveeCreee?" - "+v.cuveeCreee:""}</option>
                            ))}
                          </select>
                          {ec.vendangeId&&(()=>{ const vd=vendanges.find(v=>v.id===ec.vendangeId); return vd?.numeroMarc?<div style={{fontSize:"10px",color:"#2C3E50",marginTop:"2px"}}>🏷 Marc {vd.numeroMarc} sera reporté</div>:null; })()}
                        </div>}
                      </div>
                    ))}
                    <div style={{fontSize:"11px",color:"#533AB7",fontWeight:500}}>
                      Total cuves : {(mvtForm.entonnageCuves||[]).reduce((s,ec)=>s+(parseFloat(ec.volume)||0),0).toFixed(2)} HL
                    </div>
                  </div>
                  <div>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"4px"}}>
                      <span style={s.lbl}>Futs destination</span>
                      <button style={s.ghostSm} onClick={()=>setMvtForm(f=>({...f,entonnageFuts:[...(f.entonnageFuts||[]),{futId:"",volume:""}]}))}>+ Ajouter</button>
                    </div>
                    {(mvtForm.entonnageFuts||[{futId:"",volume:""}]).map((ef,i)=>(
                      <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 100px auto",gap:"8px",marginBottom:"6px",alignItems:"end"}}>
                        <div>
                          <select style={s.sel} value={ef.futId} onChange={e=>setMvtForm(f=>({...f,entonnageFuts:f.entonnageFuts.map((x,j)=>j===i?{...x,futId:e.target.value}:x)}))}>
                            <option value="">Selectionner...</option>
                            {tonneaux.filter(t=>t.statut==="vide"||(t.contenuActuel||0)<(t.volume||0)).map(t=>(
                              <option key={t.id} value={t.id}>{t.id}{t.denomination?" - "+t.denomination:""} ({Math.max(0,(t.volume||0)-(t.contenuActuel||0))}L dispo)</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <input type="number" step="0.1" style={s.inp} placeholder="HL" value={ef.volume} onChange={e=>setMvtForm(f=>({...f,entonnageFuts:f.entonnageFuts.map((x,j)=>j===i?{...x,volume:e.target.value}:x)}))}/>
                        </div>
                        {i>0&&<button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4"}} onClick={()=>setMvtForm(f=>({...f,entonnageFuts:f.entonnageFuts.filter((_,j)=>j!==i)}))}>x</button>}
                        {i===0&&<div/>}
                      </div>
                    ))}
                    {(mvtForm.entonnageFuts||[]).length>0&&(
                      <div style={{fontSize:"11px",color:"#9a8870",marginTop:"4px"}}>
                        Total : {(mvtForm.entonnageFuts||[]).reduce((s,ef)=>s+(parseFloat(ef.volume)||0),0).toFixed(2)} HL
                      </div>
                    )}
                  </div>
                </div>
              )}
              {mvtForm.type==="soutirage"&&mvtForm.futSource[0]&&mvtForm.futDest&&mvtForm.volume&&(
                <div style={{background:"#d0f0dc",border:"1px solid #a8d4b4",borderRadius:"5px",padding:"10px 12px",fontSize:"12px"}}>
                  <div style={{color:"#1a7a40",fontWeight:600,marginBottom:"3px"}}>Aperçu</div>
                  <div style={{color:"#6a5838"}}>{mvtForm.futSource[0]} : {getTonneau(mvtForm.futSource[0])?.contenuActuel}L &rarr; <strong style={{color:"#1a1205"}}>{Math.max(0,(getTonneau(mvtForm.futSource[0])?.contenuActuel||0)-parseFloat(mvtForm.volume||0))}L</strong></div>
                  <div style={{color:"#6a5838"}}>{mvtForm.futDest} : {getTonneau(mvtForm.futDest)?.contenuActuel}L &rarr; <strong style={{color:"#1a1205"}}>{Math.min((getTonneau(mvtForm.futDest)?.volume||999),(getTonneau(mvtForm.futDest)?.contenuActuel||0)+parseFloat(mvtForm.volume||0))}L</strong></div>
                </div>
              )}
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"1px solid #cfc0a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowMvtForm(false)}>Annuler</button>
                <button style={s.btn} onClick={submitMouvement}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL DÉGUSTATION == */}
      {showDegForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"720px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"'Playfair Display',serif",fontSize:"18px",color:"#8B7355"}}>Nouvelle dégustation</div>
              <button style={s.ghost} onClick={()=>setShowDegForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                <div><span style={s.lbl}>Fût *</span>
                  <select style={s.sel} value={degForm.futId} onChange={e=>setDegForm(f=>({...f,futId:e.target.value}))}>
                    <option value="">Sélectionner...</option>
                    {tonneaux.map(t=><option key={t.id} value={t.id}>{t.id} - {t.denomination}</option>)}
                  </select>
                </div>
                <div><span style={s.lbl}>Session *</span><input style={s.inp} placeholder="ex. Avril 2026" value={degForm.session} onChange={e=>setDegForm(f=>({...f,session:e.target.value}))}/></div>
                <div><span style={s.lbl}>Date</span><input type="date" style={s.inp} value={degForm.date} onChange={e=>setDegForm(f=>({...f,date:e.target.value}))}/></div>
              </div>

              {/* Tableau de saisie multi-dégustateurs */}
              <div>
                <span style={s.lbl}>Notes par dégustateur</span>
                <div style={{border:"1px solid #cfc0a0",borderRadius:"6px",overflow:"hidden"}}>
                  <div style={{display:"grid",gridTemplateColumns:"120px 80px 80px 80px 1fr",gap:"0",background:"#F8F6F2",padding:"7px 10px",fontSize:"10px",letterSpacing:"0.07em",textTransform:"uppercase",color:"#8a7248"}}>
                    <div>Dégustateur</div><div>Boisé /3</div><div>Longueur /3</div><div>Note G /5</div><div>Commentaire</div>
                  </div>
                  {degForm.lignes.map((l,i)=>(<div key={i} style={{display:"contents"}}>
                    <div key={l.degustateur} style={{display:"grid",gridTemplateColumns:"120px 80px 80px 80px 1fr",gap:"0",borderTop:"1px solid #d0c4a0",padding:"5px 8px",alignItems:"center"}}>
                      <div style={{fontSize:"12px",color:"#8B7355",padding:"0 2px"}}>{l.degustateur}</div>
                      <div style={{padding:"0 4px"}}><input type="number" min="0" max="3" step="0.5" style={{...s.inp,padding:"4px 6px",fontSize:"12px"}} placeholder="-" value={l.boise} onChange={e=>{const lg=[...degForm.lignes];lg[i]={...lg[i],boise:e.target.value};setDegForm(f=>({...f,lignes:lg}));}}/></div>
                      <div style={{padding:"0 4px"}}><input type="number" min="0" max="3" step="0.5" style={{...s.inp,padding:"4px 6px",fontSize:"12px"}} placeholder="-" value={l.longueur} onChange={e=>{const lg=[...degForm.lignes];lg[i]={...lg[i],longueur:e.target.value};setDegForm(f=>({...f,lignes:lg}));}}/></div>
                      <div style={{padding:"0 4px"}}><input type="number" min="0" max="5" step="0.5" style={{...s.inp,padding:"4px 6px",fontSize:"12px"}} placeholder="-" value={l.noteG} onChange={e=>{const lg=[...degForm.lignes];lg[i]={...lg[i],noteG:e.target.value};setDegForm(f=>({...f,lignes:lg}));}}/></div>
                      <div style={{padding:"0 4px"}}><input style={{...s.inp,padding:"4px 6px",fontSize:"12px"}} placeholder="Commentaire libre..." value={l.commentaire} onChange={e=>{const lg=[...degForm.lignes];lg[i]={...lg[i],commentaire:e.target.value};setDegForm(f=>({...f,lignes:lg}));}}/></div>
                    </div>
                  </div>))}
                </div>
              </div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"1px solid #cfc0a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowDegForm(false)}>Annuler</button>
                <button style={s.btn} onClick={submitDegustation}>Enregistrer les notes</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL IMPORT CSV == */}
      {showImport&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"620px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"'Playfair Display',serif",fontSize:"18px",color:"#8B7355"}}>Importer des notes depuis Excel</div>
              <button style={s.ghost} onClick={()=>{setShowImport(false);setImportMsg("");}}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div style={{background:"#F8F6F2",borderRadius:"6px",padding:"14px",fontSize:"12px",color:"#6a5838",lineHeight:"1.7"}}>
                <div style={{color:"#5a4a30",marginBottom:"8px",fontWeight:600}}>Format attendu (CSV séparé par ;)</div>
                <code style={{display:"block",color:"#8B7355",fontSize:"11px",marginBottom:"6px"}}>fut_id;session;date;degustateur;boise;longueur;note_g;commentaire</code>
                <code style={{display:"block",color:"#7a6840",fontSize:"11px"}}>23.28;Avril 2026;2026-04-15;Flavien;1;1.5;3;Nez grillé net droit</code>
                <code style={{display:"block",color:"#7a6840",fontSize:"11px"}}>23.28;Avril 2026;2026-04-15;Sébastien;1.5;2.5;4.5;Equilibré fruit/bois</code>
                <div style={{marginTop:"8px",color:"#8a7248",fontSize:"11px"}}> Dans Excel : Fichier &rarr; Enregistrer sous &rarr; CSV (séparateur point-virgule). Les colonnes <em>boise</em>, <em>longueur</em> et <em>date</em> sont optionnelles.</div>
              </div>
              <div>
                <span style={s.lbl}>Coller le contenu CSV ici</span>
                <textarea style={{...s.inp,height:"160px",resize:"vertical",fontSize:"12px"}} placeholder={"fut_id;session;date;degustateur;boise;longueur;note_g;commentaire\n23.28;Avril 2026;2026-04-15;Flavien;1;1.5;3;Nez grillé net droit"} value={importText} onChange={e=>setImportText(e.target.value)}/>
              </div>
              {importMsg&&<div style={{padding:"10px 14px",background:importMsg.startsWith("OK")?"#0F6E5618":"#A32D2D18",border:`1px solid ${importMsg.startsWith("OK")?"#0F6E5633":"#A32D2D33"}`,borderRadius:"5px",fontSize:"13px",color:importMsg.startsWith("OK")?"#1a7a40":"#cc2222"}}>{importMsg}</div>}
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"1px solid #cfc0a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowImport(false);setImportMsg("");}}>Fermer</button>
                <button style={s.btn} onClick={handleImport}>Importer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL AJOUT / MODIFICATION FÛT == */}
      {showFutForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"560px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"22px"}}>
              <div style={{fontFamily:"'Playfair Display',serif",fontSize:"18px",color:"#8B7355"}}>
                {editingFut ? `Modifier - ${editingFut.id}` : "Nouveau fût / Cuve"}
              </div>
              <button style={s.ghost} onClick={()=>{setShowFutForm(false);setEditingFut(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>

              {/* N° fût */}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div>
                  <span style={s.lbl}>N° Fût / Nom *</span>
                  <input style={s.inp} value={futForm.id}
                    readOnly={!!editingFut}
                    onChange={e=>setFutForm(f=>({...f,id:e.target.value}))}
                    placeholder="ex. 23.28, Foudre 7, Cuve Meunier"/>

                </div>
                <div>
                  <span style={s.lbl}>Appellation *</span>
                  <select style={s.sel} value={futForm.appellation} onChange={e=>{
                    const v=e.target.value;
                    // si vins_clairs, synchro le millésime
                    if(v.startsWith("vins_clairs_")){
                      const yr=v.replace("vins_clairs_","");
                      setFutForm(f=>({...f,appellation:v,millesime:yr}));
                    } else {
                      setFutForm(f=>({...f,appellation:v}));
                    }
                  }}>
                    <option value="">-- Vide --</option>
                    <optgroup label="Vins clairs (par millésime)">
                      {/* années déjà présentes */}
                      {vinsClairsAnnes.map(k=>{
                        const yr=k.replace("vins_clairs_","").replace("vins_clairs","");
                        return <option key={k} value={k}>Vins clairs {yr||"(sans année)"}</option>;
                      })}
                      {/* option pour créer une nouvelle année */}
                      {[2024,2025,2026,2027,2028].filter(y=>!vinsClairsAnnes.includes(`vins_clairs_${y}`)).map(y=>(
                        <option key={y} value={`vins_clairs_${y}`}>+ Vins clairs {y} (nouveau)</option>
                      ))}
                    </optgroup>
                    <optgroup label="Autres appellations">
                      {Object.entries(APPELLATION_FIXED).map(([k,a])=>(
                        <option key={k} value={k}>{a.label}</option>
                      ))}
                    </optgroup>
                  </select>
                </div>
              </div>

              {/* Marc + Denomination + millesime */}
              <div style={{display:"grid",gridTemplateColumns:"100px 2fr 1fr",gap:"12px"}}>
                <div>
                  <span style={s.lbl}>N° Marc</span>
                  <input type="number" style={s.inp} placeholder="ex. 5"
                    value={futForm.marc||""}
                    onChange={e=>setFutForm(f=>({...f,marc:e.target.value}))}/>
                </div>
                <div>
                  <span style={s.lbl}>Dénomination / Cuvée *</span>
                  <input style={s.inp} value={futForm.denomination}
                    onChange={e=>setFutForm(f=>({...f,denomination:e.target.value}))}
                    placeholder="ex. FONTINETTE, VDR ARPENT ROUGE"/>
                </div>
                <div>
                  <span style={s.lbl}>Millésime</span>
                  <input type="number" style={s.inp} value={futForm.millesime}
                    onChange={e=>setFutForm(f=>({...f,millesime:e.target.value}))}
                    placeholder="ex. 2025"/>
                </div>
              </div>

              {/* Volume + contenu actuel */}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div>
                  <span style={s.lbl}>Volume total (L) *</span>
                  <input type="number" style={s.inp} value={futForm.volume}
                    onChange={e=>setFutForm(f=>({...f,volume:e.target.value}))}
                    placeholder="ex. 228, 320, 500, 4000"/>
                </div>
                <div>
                  <span style={s.lbl}>Contenu actuel (L)</span>
                  <input type="number" style={s.inp} value={futForm.contenuActuel}
                    onChange={e=>setFutForm(f=>({...f,contenuActuel:e.target.value}))}
                    placeholder="Laissez vide = volume max"/>
                </div>
              </div>

              {/* Tonnelier + grain + chauffe */}
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                <div>
                  <span style={s.lbl}>Tonnelier</span>
                  <input style={s.inp} value={futForm.tonnelier}
                    onChange={e=>setFutForm(f=>({...f,tonnelier:e.target.value}))}
                    placeholder="ex. Seguin Moreau"/>
                </div>
                <div>
                  <span style={s.lbl}>Année du fût</span>
                  <input style={s.inp} value={futForm.anneeFut||""}
                    onChange={e=>setFutForm(f=>({...f,anneeFut:e.target.value}))}
                    placeholder="ex. 2022"/>
                </div>
                <div>
                  <span style={s.lbl}>Grain</span>
                  <input style={s.inp} value={futForm.grain}
                    onChange={e=>setFutForm(f=>({...f,grain:e.target.value}))}
                    placeholder="ex. GF, Pierre"/>
                </div>
                <div>
                  <span style={s.lbl}>Chauffe</span>
                  <input style={s.inp} value={futForm.chauffe}
                    onChange={e=>setFutForm(f=>({...f,chauffe:e.target.value}))}
                    placeholder="ex. ML, GC, EP"/>
                </div>
                <div>
                  <span style={s.lbl}>Modèle</span>
                  <input style={s.inp} value={futForm.modele||""} list="fut-modeles"
                    onChange={e=>setFutForm(f=>({...f,modele:e.target.value}))}
                    placeholder="ex. Bordelais, Bourguignon"/>
                  <datalist id="fut-modeles">{[...new Set(tonneaux.map(t=>(t.modele||"").trim()).filter(Boolean))].sort().map(m=><option key={m} value={m}/>)}</datalist>
                </div>
                <div>
                  <span style={s.lbl}>Origine</span>
                  <input style={s.inp} value={futForm.origine||""} list="fut-origines"
                    onChange={e=>setFutForm(f=>({...f,origine:e.target.value}))}
                    placeholder="ex. Forêt de Tronçais, Bertranges"/>
                  <datalist id="fut-origines">{[...new Set(tonneaux.map(t=>(t.origine||"").trim()).filter(Boolean))].sort().map(m=><option key={m} value={m}/>)}</datalist>
                </div>
              </div>

              {/* Certification + statut */}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div>
                  <span style={s.lbl}>Certification</span>
                  <select style={s.sel} value={futForm.certif} onChange={e=>setFutForm(f=>({...f,certif:e.target.value}))}>
                    <option value="BIO">BIO</option>
                    <option value="NON BIO">NON BIO</option>
                    <option value="">-</option>
                  </select>
                </div>
                <div>
                  <span style={s.lbl}>Statut initial</span>
                  <select style={s.sel} value={futForm.statut} onChange={e=>setFutForm(f=>({...f,statut:e.target.value}))}>
                    <option value="actif">Actif</option>
                    <option value="surveillance">Surveillance</option>
                    <option value="vide">Vide</option>
                  </select>
                </div>
              </div>

              {/* Aperçu */}
              {futForm.id && futForm.volume && (
                <div style={{background:"#F8F6F2",borderRadius:"5px",padding:"10px 14px",fontSize:"12px",color:"#6a5838",display:"flex",alignItems:"center",gap:"10px"}}>
                  {futForm.appellation && <span style={{width:"8px",height:"8px",borderRadius:"50%",background:getApc(futForm.appellation).color,flexShrink:0}}/>}
                  <span style={{color:"#1a1205",fontWeight:600}}>{futForm.id}</span>
                  <span>{futForm.denomination||"-"}</span>
                  {futForm.millesime && <span style={{color:"#7a6840"}}>· {futForm.millesime}</span>}
                  <span style={{marginLeft:"auto",color:"#8B7355",fontWeight:600}}>{futForm.volume} L</span>
                </div>
              )}

              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",borderTop:"1px solid #cfc0a0",paddingTop:"14px"}}>
                <div>
                  {editingFut && (
                    <button style={{...s.ghost,color:"#cc2222",borderColor:"#A32D2D33",fontSize:"12px"}} onClick={()=>deleteFut(editingFut.id)}>
                      <i className="ti ti-trash" style={{marginRight:"5px"}}/>Supprimer ce fût
                    </button>
                  )}
                </div>
                <div style={{display:"flex",gap:"8px"}}>
                  <button style={s.ghost} onClick={()=>{setShowFutForm(false);setEditingFut(null);}}>Annuler</button>
                  <button style={s.btn} onClick={submitFut}>
                    <i className="ti ti-check" style={{marginRight:"5px"}}/>
                    {editingFut ? "Enregistrer" : "Ajouter"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL RÉINITIALISATION */}

      {/* == MODAL EDITION NOTE DEGUSTATION == */}
      {showEditDeg && editingNote && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"480px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>
                Modifier la note - {editingNote.degustateur}
              </div>
              <button style={s.ghost} onClick={()=>setShowEditDeg(false)}>x</button>
            </div>
            <div style={{fontSize:"12px",color:"#7a6840",marginBottom:"16px",padding:"8px 12px",background:"#F0EDE8",borderRadius:"6px",border:"0.5px solid #d4c4a0"}}>
              Fut <strong style={{color:"#8B7355"}}>{editingNote.futId}</strong> - Session <strong>{editingNote.session}</strong>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                <div><span style={s.lbl}>Boise /3</span>
                  <input type="number" min="0" max="3" step="0.5" style={s.inp} value={editNoteForm.boise} onChange={e=>setEditNoteForm(f=>({...f,boise:e.target.value}))}/></div>
                <div><span style={s.lbl}>Longueur /3</span>
                  <input type="number" min="0" max="3" step="0.5" style={s.inp} value={editNoteForm.longueur} onChange={e=>setEditNoteForm(f=>({...f,longueur:e.target.value}))}/></div>
                <div><span style={s.lbl}>Note globale /5</span>
                  <input type="number" min="0" max="5" step="0.5" style={s.inp} value={editNoteForm.noteG} onChange={e=>setEditNoteForm(f=>({...f,noteG:e.target.value}))}/></div>
              </div>
              <div>
                <span style={s.lbl}>Date</span>
                <input type="date" style={s.inp} value={editNoteForm.date} onChange={e=>setEditNoteForm(f=>({...f,date:e.target.value}))}/>
              </div>
              {editNoteForm.date!==editingNote.date && (
                <div style={{fontSize:"11px",color:"#c47800",background:"#fff6e0",border:"0.5px solid #e8c888",borderRadius:"4px",padding:"6px 10px"}}>
                  La date sera mise a jour pour toutes les notes de la session "{editingNote.session}" sur ce fût.
                </div>
              )}
              <div><span style={s.lbl}>Commentaire</span>
                <textarea style={{...s.inp,height:"80px",resize:"vertical"}} value={editNoteForm.commentaire} onChange={e=>setEditNoteForm(f=>({...f,commentaire:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowEditDeg(false)}>Annuler</button>
                <button style={s.btn} onClick={saveEditNote}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL CAMPAGNE == */}
      {showCampForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"460px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Nouvelle campagne - {campFutId}</div>
              <button style={s.ghost} onClick={()=>setShowCampForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Annee de campagne *</span>
                  <input type="number" style={s.inp} placeholder="ex. 2025" value={campForm.annee} onChange={e=>setCampForm(f=>({...f,annee:e.target.value}))}/></div>
                <div><span style={s.lbl}>Millesime du vin</span>
                  <input type="number" style={s.inp} placeholder="ex. 2025" value={campForm.millesime} onChange={e=>setCampForm(f=>({...f,millesime:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>Denomination / Cuvee *</span>
                <input style={s.inp} placeholder="ex. FONTINETTE, ARPENTS ROUGE..." value={campForm.denomination} onChange={e=>setCampForm(f=>({...f,denomination:e.target.value}))}/></div>
              <div><span style={s.lbl}>Notes</span>
                <textarea style={{...s.inp,height:"64px",resize:"vertical"}} placeholder="Observations..." value={campForm.notes} onChange={e=>setCampForm(f=>({...f,notes:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowCampForm(false)}>Annuler</button>
                <button style={s.btn} onClick={submitCampagne}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL PARCELLE == */}
      {showParcelleForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"560px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingParcelle?"Modifier la parcelle":"Nouvelle parcelle"}</div>
              <button style={s.ghost} onClick={()=>setShowParcelleForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Nom de la parcelle *</span>
                  <input style={s.inp} placeholder="ex. Les Grouttes..." value={parcelleForm.nom} onChange={e=>setParcelleForm(f=>({...f,nom:e.target.value}))}/></div>
                <div><span style={s.lbl}>Certification</span>
                  <select style={s.sel} value={parcelleForm.certification||"BIO"} onChange={e=>setParcelleForm(f=>({...f,certification:e.target.value}))}>
                    <option value="BIO">BIO</option>
                    <option value="NON BIO">NON BIO</option>
                    <option value="C1">C1 (1ere annee conversion)</option>
                    <option value="C2">C2 (2eme annee conversion)</option>
                    <option value="C3">C3 (3eme annee conversion)</option>
                  </select></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                <div><span style={s.lbl}>Année de plantation</span>
                  <input type="number" style={s.inp} placeholder="ex. 2024" value={parcelleForm.anneePlantation||""} onChange={e=>setParcelleForm(f=>({...f,anneePlantation:e.target.value}))}/>
                  <div style={{fontSize:"10px",color:"#9a8870",marginTop:"2px"}}>Laisser vide si en production</div></div>
                <div><span style={s.lbl}>Cépage(s)</span>
                  <input style={s.inp} placeholder="ex. Chardonnay + Pinot Noir..." value={parcelleForm.cepage} onChange={e=>setParcelleForm(f=>({...f,cepage:e.target.value}))}/>
                  <div style={{fontSize:"10px",color:"#9a8870",marginTop:"2px"}}>Séparer par " + " pour plusieurs cépages</div></div>
                <div><span style={s.lbl}>Surface (ha)</span>
                  <input type="number" step="0.01" style={s.inp} placeholder="ex. 0.35" value={parcelleForm.surface} onChange={e=>setParcelleForm(f=>({...f,surface:e.target.value}))}/></div>
                <div><span style={s.lbl}>Commune / Lieu-dit</span>
                  <input style={s.inp} placeholder="ex. Vincelles..." value={parcelleForm.commune} onChange={e=>setParcelleForm(f=>({...f,commune:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>Observations</span>
                <textarea style={{...s.inp,height:"58px",resize:"vertical"}} placeholder="Notes sur la parcelle..." value={parcelleForm.observations||""} onChange={e=>setParcelleForm(f=>({...f,observations:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowParcelleForm(false)}>Annuler</button>
                <button style={s.btn} onClick={submitParcelle}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL RENDEMENT == */}
      {showApportsPanel&&Object.keys(showApportsPanel).some(k=>showApportsPanel[k]===true)&&(()=>{
        const parcelleId = Object.keys(showApportsPanel).find(k=>showApportsPanel[k]===true);
        const parc = parcelles.find(p=>p.id===parcelleId);
        const apports = apportsParcelles.filter(a=>a.parcelleId===parcelleId).sort((a,b)=>new Date(b.date)-new Date(a.date));
        const annees = [...new Set(apports.map(a=>a.campagne))].sort().reverse();
        const exportApportsPDF = () => {
          const rows = annees.map(an=>{
            const apportsAn = apports.filter(a=>a.campagne===an);
            const kgAn = apportsAn.reduce((s,a)=>s+(parseFloat(a.poidsNet)||0),0);
            const surf = parseFloat(parc?.surface)||0;
            const jours = [...new Set(apportsAn.map(a=>a.date))].sort();
            const joursHtml = jours.map(jour=>{
              const apportsJour = apportsAn.filter(a=>a.date===jour).sort((a,b)=>(a.heure||"").localeCompare(b.heure||""));
              const kgJour = apportsJour.reduce((s,a)=>s+(parseFloat(a.poidsNet)||0),0);
              return `<div style="margin-top:14px;padding:6px 10px;background:#eef1f4;border-left:3px solid #4A6274;display:flex;justify-content:space-between;font-size:12px;font-weight:600;color:#2C3E50">
                  <span>${fmt(jour)}</span><span>${kgJour.toLocaleString()} kg</span>
                </div>
                <table width="100%" style="border-collapse:collapse;font-size:11px;margin-bottom:2px">
                  <tr style="background:#f7f9fa">
                    <th style="padding:4px 6px;text-align:left;border:0.5px solid #d0d8e0;width:55px">Heure</th>
                    <th style="padding:4px 6px;text-align:left;border:0.5px solid #d0d8e0">Opérateur</th>
                    <th style="padding:4px 6px;text-align:right;border:0.5px solid #d0d8e0;width:65px">Cagettes</th>
                    <th style="padding:4px 6px;text-align:right;border:0.5px solid #d0d8e0;width:85px">Poids net</th>
                    <th style="padding:4px 6px;text-align:center;border:0.5px solid #d0d8e0;width:55px">Marc</th>
                    <th style="padding:4px 6px;text-align:left;border:0.5px solid #d0d8e0">Note</th>
                  </tr>
                  ${apportsJour.map(a=>`<tr>
                    <td style="padding:4px 6px;border:0.5px solid #e0e8f0">${a.heure||"-"}</td>
                    <td style="padding:4px 6px;border:0.5px solid #e0e8f0">${a.operateur||"-"}</td>
                    <td style="padding:4px 6px;border:0.5px solid #e0e8f0;text-align:right">${a.nbCagettes||"-"}</td>
                    <td style="padding:4px 6px;border:0.5px solid #e0e8f0;text-align:right;font-weight:500">${parseInt(a.poidsNet).toLocaleString()} kg</td>
                    <td style="padding:4px 6px;border:0.5px solid #e0e8f0;text-align:center;font-weight:600;color:#7a5200">${a.numeroMarc||"-"}</td>
                    <td style="padding:4px 6px;border:0.5px solid #e0e8f0;font-style:italic;color:#6a5838;font-size:10px">${a.notes||""}</td>
                  </tr>`).join("")}
                </table>`;
            }).join("");
            return `<h3 style="color:#2C3E50;margin:22px 0 4px;border-bottom:1px solid #d0d8e0;padding-bottom:6px">Campagne ${an} — Total ${kgAn.toLocaleString()} kg${surf>0?" / "+Math.round(kgAn/surf).toLocaleString()+" kg/ha":""}</h3>${joursHtml}`;
          }).join("");
          const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:Georgia,serif;margin:20px;color:#1a2530}h1{color:#2C3E50;border-bottom:1px solid #d0d8e0;padding-bottom:8px}</style></head><body><h1>${parc?.nom} — Apports</h1>${rows}</body></html>`;
          const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
        };
        return (
          <div style={s.modal}>
            <div style={{...s.modalBox,width:"700px",maxHeight:"80vh",overflowY:"auto"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"16px",position:"sticky",top:0,background:"white",paddingBottom:"12px",borderBottom:"0.5px solid #d4c4a0"}}>
                <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{parc?.nom} — Apports</div>
                <div style={{display:"flex",gap:"8px"}}>
                  <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={exportApportsPDF}>↓ PDF</button>
                  <button style={s.ghost} onClick={()=>setShowApportsPanel({})}>x</button>
                </div>
              </div>
              {annees.length===0&&<div style={{color:"#9a8870",fontStyle:"italic"}}>Aucun apport enregistré.</div>}
              {annees.map(an=>{
                const apportsAn = apports.filter(a=>a.campagne===an);
                const kgAn = apportsAn.reduce((s,a)=>s+(parseFloat(a.poidsNet)||0),0);
                const surf = parseFloat(parc?.surface)||0;
                return (
                  <div key={an} style={{marginBottom:"20px"}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"8px"}}>
                      <div style={{fontFamily:"Georgia,serif",fontSize:"14px",color:"#2C3E50",fontWeight:500}}>Campagne {an}</div>
                      <div style={{fontSize:"12px",color:"#9a8870"}}>{kgAn.toLocaleString()} kg{surf>0&&<span> — {Math.round(kgAn/surf).toLocaleString()} kg/ha</span>}</div>
                    </div>
                    <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                      <thead>
                        <tr style={{borderBottom:"0.5px solid #d4c4a0",background:"#f4f6f7"}}>
                          <th style={{textAlign:"left",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Date</th>
                          <th style={{textAlign:"left",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Heure</th>
                          <th style={{textAlign:"left",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Opérateur</th>
                          <th style={{textAlign:"right",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Cagettes</th>
                          <th style={{textAlign:"right",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Poids net</th>
                          <th style={{textAlign:"center",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Marc</th>
                          <th style={{width:"20px"}}></th>
                        </tr>
                      </thead>
                      <tbody>
                        {apportsAn.map(a=>(
                          <React.Fragment key={a.id}>
                          <tr style={{borderBottom:a.notes?"none":"0.5px solid #ede5d4"}}>
                            <td style={{padding:"5px 8px",color:"#2C3E50"}}>{fmt(a.date)}</td>
                            <td style={{padding:"5px 8px",color:"#6a5838"}}>{a.heure||"-"}</td>
                            <td style={{padding:"5px 8px",color:"#2C3E50"}}>{a.operateur||"-"}</td>
                            <td style={{padding:"5px 8px",color:"#9a8870",textAlign:"right"}}>{a.nbCagettes||"-"}</td>
                            <td style={{padding:"5px 8px",fontWeight:500,color:"#2d6a00",textAlign:"right"}}>{parseInt(a.poidsNet).toLocaleString()} kg</td>
                            <td style={{padding:"5px 8px",textAlign:"center",color:"#7a5200",fontWeight:500}}>{a.numeroMarc||"-"}</td>
                            <td style={{padding:"5px 8px",whiteSpace:"nowrap"}}>
                              <button style={{background:"none",border:"none",cursor:"pointer",color:"#8B7355",fontSize:"12px",marginRight:"8px"}} onClick={()=>{setApportForm({date:a.date,heure:a.heure||"",operateur:a.operateur||"",nbCagettes:a.nbCagettes||"",poidsNet:a.poidsNet||"",campagne:a.campagne,notes:a.notes||"",numeroMarc:a.numeroMarc||""});setEditingApport(a);setShowApportForm(parc.id);}}>✎</button>
                              <button style={{background:"none",border:"none",cursor:"pointer",color:"#cc2222",fontSize:"13px"}} onClick={()=>{if(window.confirm("Supprimer ?")){ setApportsParcelles(prev=>prev.filter(x=>x.id!==a.id)); deleteApportParcelle(a.id); }}}>×</button>
                            </td>
                          </tr>
                          {a.notes&&(
                            <tr style={{borderBottom:"0.5px solid #ede5d4"}}>
                              <td colSpan={7} style={{padding:"0 8px 6px 8px",color:"#7a6840",fontSize:"11px"}}>📝 {a.notes}</td>
                            </tr>
                          )}
                          </React.Fragment>
                        ))}
                        <tr style={{borderTop:"1px solid #d4c4a0",background:"#f4f6f7"}}>
                          <td colSpan={4} style={{padding:"5px 8px",fontWeight:500,color:"#2C3E50"}}>Total</td>
                          <td style={{padding:"5px 8px",fontWeight:700,color:"#2d6a00",textAlign:"right"}}>{kgAn.toLocaleString()} kg</td>
                          <td></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}
      {showApportForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"400px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingApport?"Modifier l'apport":"Nouvel apport"}</div>
              <button style={s.ghost} onClick={()=>{setShowApportForm(null);setEditingApport(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Campagne</span>
                  <input type="number" style={s.inp} placeholder="2026" value={apportForm.campagne} onChange={e=>setApportForm(f=>({...f,campagne:e.target.value}))}/></div>
                <div><span style={s.lbl}>Date</span>
                  <input type="date" style={s.inp} value={apportForm.date} onChange={e=>setApportForm(f=>({...f,date:e.target.value}))}/></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Heure d'arrivée</span>
                  <input type="time" style={s.inp} value={apportForm.heure||""} onChange={e=>setApportForm(f=>({...f,heure:e.target.value}))}/></div>
                <div><span style={s.lbl}>Opérateur</span>
                  <input style={s.inp} placeholder="Nom de l'opérateur" value={apportForm.operateur} onChange={e=>setApportForm(f=>({...f,operateur:e.target.value}))}/></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Nb cagettes / stamps</span>
                  <input type="number" style={s.inp} placeholder="ex. 120" value={apportForm.nbCagettes} onChange={e=>setApportForm(f=>({...f,nbCagettes:e.target.value}))}/></div>
                <div><span style={s.lbl}>Poids net (kg) *</span>
                  <input type="number" style={s.inp} placeholder="ex. 2500" value={apportForm.poidsNet} onChange={e=>setApportForm(f=>({...f,poidsNet:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>N° de marc</span>
                <input style={s.inp} placeholder="ex. 1, 2, 3..." value={apportForm.numeroMarc||""} onChange={e=>setApportForm(f=>({...f,numeroMarc:e.target.value}))}/>
                <div style={{fontSize:"10px",color:"#9a8870",marginTop:"2px"}}>Le marc (pressurage) dans lequel cet apport a été pressé.</div></div>
              <div><span style={s.lbl}>Note</span>
                <textarea style={{...s.inp,height:"56px",resize:"vertical"}} placeholder="ex. Etat sanitaire, prestataire, remarque particulière..." value={apportForm.notes||""} onChange={e=>setApportForm(f=>({...f,notes:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowApportForm(null);setEditingApport(null);}}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!apportForm.poidsNet) return alert("Le poids net est requis.");
                  const a = editingApport
                    ? {...editingApport, ...apportForm, parcelleId:showApportForm}
                    : {id:"ap_"+Date.now(), parcelleId:showApportForm, ...apportForm, timestamp:new Date().toISOString()};
                  setApportsParcelles(prev=> editingApport ? prev.map(x=>x.id===a.id?a:x) : [a,...prev]);
                  saveApportParcelle(a);
                  setShowApportForm(null);
                  setEditingApport(null);
                }}>{editingApport?"Enregistrer les modifications":"Enregistrer"}</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {showCuveHistorique&&(()=>{
        const cuve = cuvesCuverie.find(c=>c.id===showCuveHistorique);
        // Mouvements lies a cette cuve : entonnage (cuve source), assemblage (reception/tirage/retour), tirages
        const evts = [];
        mouvements.filter(m=>m.type==="entonnage"&&(m.entonnageCuves||[]).some(ec=>ec.cuveId===showCuveHistorique)).forEach(m=>{
          const ec = (m.entonnageCuves||[]).find(ec=>ec.cuveId===showCuveHistorique);
          evts.push({date:m.date,type:"Entonnage (sortie)",detail:"Vers fûts",volume:-(parseFloat(ec?.volume)||0)*100,campagne:m.date?.slice(0,4)});
        });
        assemblages.forEach(a=>{
          if(a.cuveAssemblageId===showCuveHistorique) {
            const volTotal = (a.sources||[]).reduce((s,src)=>s+(parseFloat(src.volume)||0),0);
            const volSortie = (parseFloat(a.destTirageVol)||0)+((a.destRetours||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0))+((a.destRetoursRI||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0));
            evts.push({date:a.date,type:"Assemblage (réception)",detail:a.nomCuvee,volume:volTotal-volSortie,campagne:a.date?.slice(0,4)});
          }
          if(a.destTirageId===showCuveHistorique) {
            evts.push({date:a.date,type:"Assemblage → Tirage",detail:a.nomCuvee,volume:parseFloat(a.destTirageVol)||0,campagne:a.date?.slice(0,4)});
          }
          (a.destRetours||[]).filter(r=>r.id==="cuve_"+showCuveHistorique).forEach(r=>{
            evts.push({date:a.date,type:"Assemblage → Retour réserve",detail:a.nomCuvee,volume:parseFloat(r.volume)||0,campagne:a.date?.slice(0,4)});
          });
          (a.destRetoursRI||[]).filter(r=>r.id==="cuve_"+showCuveHistorique).forEach(r=>{
            evts.push({date:a.date,type:"Assemblage → Retour RI",detail:a.nomCuvee,volume:parseFloat(r.volume)||0,campagne:a.date?.slice(0,4)});
          });
          (a.sources||[]).filter(src=>src.type==="cuve"&&src.id===showCuveHistorique).forEach(src=>{
            evts.push({date:a.date,type:"Assemblage (source)",detail:a.nomCuvee,volume:-(parseFloat(src.volume)||0),campagne:a.date?.slice(0,4)});
          });
        });
        tirages.filter(t=>t.cuveCuveeId===showCuveHistorique).forEach(t=>{
          evts.push({date:t.date,type:"Tirage (sortie)",detail:t.cuveeCreee||t.nomCuvee,volume:-(parseFloat(t.volumeCuvee)||0)*100,campagne:t.date?.slice(0,4)});
        });
        evts.sort((x,y)=>new Date(y.date)-new Date(x.date));
        const annees = [...new Set(evts.map(e=>e.campagne))].sort().reverse();
        return (
          <div style={s.modal}>
            <div style={{...s.modalBox,width:"600px",maxHeight:"80vh",overflowY:"auto"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"16px",position:"sticky",top:0,background:"white",paddingBottom:"12px",borderBottom:"0.5px solid #d4c4a0"}}>
                <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{cuve?.nom} — Historique</div>
                <div style={{display:"flex",gap:"8px"}}>
                  <button style={{...s.ghostSm,fontSize:"10px",color:"#8B0000",borderColor:"#c85050"}} onClick={()=>{
                    const rows = annees.map(an=>{
                      const evtsAn = evts.filter(e=>e.campagne===an);
                      return `<h3 style="color:#2C3E50;margin:16px 0 8px">Campagne ${an}</h3>
                        <table width="100%" style="border-collapse:collapse;font-size:11px">
                          <tr style="background:#f0f4f7"><th style="padding:5px;text-align:left;border:0.5px solid #d0d8e0">Date</th><th style="padding:5px;text-align:left;border:0.5px solid #d0d8e0">Type</th><th style="padding:5px;text-align:left;border:0.5px solid #d0d8e0">Détail</th><th style="padding:5px;text-align:right;border:0.5px solid #d0d8e0">Volume</th></tr>
                        ${evtsAn.map(e=>`<tr><td style="padding:4px 5px;border:0.5px solid #e0e8f0">${fmt(e.date)}</td><td style="padding:4px 5px;border:0.5px solid #e0e8f0">${e.type}</td><td style="padding:4px 5px;border:0.5px solid #e0e8f0">${e.detail||"-"}</td><td style="padding:4px 5px;border:0.5px solid #e0e8f0;text-align:right;color:${e.volume>=0?"#2d6a00":"#cc2222"}">${e.volume>=0?"+":""}${Math.round(e.volume)} L</td></tr>`).join("")}
                        </table>`;
                    }).join("");
                    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:Georgia,serif;margin:20px;color:#1a2530}h1{color:#2C3E50;border-bottom:1px solid #d0d8e0;padding-bottom:8px}</style></head><body><h1>${cuve?.nom} — Historique</h1>${rows}</body></html>`;
                    const w = window.open("","_blank"); w.document.write(html); w.document.close(); setTimeout(()=>w.print(),500);
                  }}>↓ PDF</button>
                  <button style={s.ghost} onClick={()=>setShowCuveHistorique(null)}>x</button>
                </div>
              </div>
              {evts.length===0&&<div style={{color:"#9a8870",fontStyle:"italic"}}>Aucun mouvement enregistré.</div>}
              {annees.length>0&&<div style={{display:"flex",gap:"0",marginBottom:"12px",borderBottom:"1px solid #d4c4a0",flexWrap:"wrap"}}>
                {annees.map(an=>{
                  const active=(showCuveHistAnnee||annees[0])===an;
                  return <button key={an} onClick={()=>setShowCuveHistAnnee(an)} style={{padding:"6px 12px",border:"none",borderBottom:active?"2px solid #2C3E50":"2px solid transparent",background:"transparent",color:active?"#2C3E50":"#9a8870",fontWeight:active?500:400,fontSize:"12px",cursor:"pointer"}}>
                    {an} <span style={{fontSize:"10px",color:"#9a8870"}}>({evts.filter(e=>e.campagne===an).length})</span>
                  </button>;
                })}
              </div>}
              {annees.filter(an=>(showCuveHistAnnee||annees[0])===an).map(an=>(
                <div key={an}>
                  <table style={{width:"100%",borderCollapse:"collapse",fontSize:"12px"}}>
                    <thead>
                      <tr style={{borderBottom:"0.5px solid #d4c4a0",background:"#f4f6f7"}}>
                        <th style={{textAlign:"left",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Date</th>
                        <th style={{textAlign:"left",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Type</th>
                        <th style={{textAlign:"left",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Détail</th>
                        <th style={{textAlign:"right",padding:"5px 8px",color:"#4A6274",fontWeight:400}}>Volume</th>
                      </tr>
                    </thead>
                    <tbody>
                      {evts.filter(e=>e.campagne===an).map((e,i)=>(
                        <tr key={i} style={{borderBottom:"0.5px solid #ede5d4"}}>
                          <td style={{padding:"5px 8px",color:"#2C3E50"}}>{fmt(e.date)}</td>
                          <td style={{padding:"5px 8px",color:"#6a5838"}}>{e.type}</td>
                          <td style={{padding:"5px 8px",color:"#6a5838"}}>{e.detail||"-"}</td>
                          <td style={{padding:"5px 8px",fontWeight:500,textAlign:"right",color:e.volume>=0?"#2d6a00":"#cc2222"}}>{e.volume>=0?"+":""}{Math.round(e.volume)} L</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </div>
        );
      })()}
      {showPlanChai&&(
        <div style={s.modal} onClick={()=>setShowPlanChai(false)}>
          <div style={{...s.modalBox,width:"auto",maxWidth:"90vw",padding:"16px"}} onClick={e=>e.stopPropagation()}>
            <div style={{display:"flex",justifyContent:"flex-end",marginBottom:"8px"}}>
              <button style={s.ghost} onClick={()=>setShowPlanChai(false)}>x</button>
            </div>
            <img src="/plan-chai.png" alt="Plan de chai" style={{maxWidth:"100%",maxHeight:"80vh",borderRadius:"6px"}}/>
          </div>
        </div>
      )}
      {showAssemblageForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"680px",maxHeight:"85vh",overflowY:"auto"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingAssemblage?"Modifier l'assemblage":"Nouvel assemblage"}</div>
              <button style={s.ghost} onClick={()=>{setShowAssemblageForm(false);setEditingAssemblage(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Nom de cuvée *</span>
                  <input style={s.inp} placeholder="ex. Blanc de Blancs 2026" value={assemblageForm.nomCuvee} onChange={e=>setAssemblageForm(f=>({...f,nomCuvee:e.target.value}))}/></div>
                <div><span style={s.lbl}>Date</span>
                  <input type="date" style={s.inp} value={assemblageForm.date} onChange={e=>setAssemblageForm(f=>({...f,date:e.target.value}))}/></div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:"8px"}}>
                <input type="checkbox" id="assemblageIsBio" checked={bioEffectifAssemblage(assemblageForm)} onChange={e=>setAssemblageForm(f=>({...f,isBio:e.target.checked,isBioManuel:true}))} style={{width:"16px",height:"16px",cursor:"pointer"}}/>
                <label htmlFor="assemblageIsBio" style={{fontSize:"12px",color:"#2d6a00",fontWeight:500,cursor:"pointer"}}>🌿 Certification BIO</label>
              </div>

              {/* Sources */}
              <div style={{background:"#f4f6f7",borderRadius:"8px",padding:"12px"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"10px"}}>
                  <span style={{fontWeight:500,color:"#2C3E50",fontSize:"13px"}}>Sources</span>
                  <button style={s.ghostSm} onClick={()=>setAssemblageForm(f=>({...f,sources:[...f.sources,{type:"tonneau",id:"",volume:""}]}))}>+ Ajouter source</button>
                </div>
                {assemblageForm.sources.map((src,i)=>(
                  <div key={i} style={{display:"grid",gridTemplateColumns:"120px 1fr 100px 24px",gap:"8px",marginBottom:"8px",alignItems:"center"}}>
                    <select style={s.sel} value={src.type} onChange={e=>setAssemblageForm(f=>({...f,sources:f.sources.map((s,j)=>j===i?{...s,type:e.target.value,id:""}:s)}))}>
                      <option value="tonneau">Fût</option>
                      <option value="reserve">Vins de réserve</option>
                      <option value="ri">RI</option>
                      <option value="cuve">Cuve</option>
                    </select>
                    <select style={s.sel} value={src.id} onChange={e=>setAssemblageForm(f=>({...f,sources:f.sources.map((s,j)=>j===i?{...s,id:e.target.value}:s)}))}>
                      <option value="">Sélectionner...</option>
                      {src.type==="tonneau"
                        ? tonneaux.filter(t=>(t.statut!=="vide"&&t.contenuActuel>0) || t.id===src.id).map(t=><option key={t.id} value={t.id}>{t.id} — {t.id===src.id&&src.vinDenomination?src.vinDenomination:t.denomination} ({t.contenuActuel} L)</option>)
                        : src.type==="reserve"
                        ? tonneaux.filter(t=>t.appellation==="vins_reserve"&&t.contenuActuel>0).map(t=><option key={t.id} value={t.id}>{t.id}{t.denomination?" — "+t.denomination:""} ({t.contenuActuel} L)</option>)
                        : src.type==="ri"
                        ? tonneaux.filter(t=>t.appellation==="ri"&&t.contenuActuel>0).map(t=><option key={t.id} value={t.id}>{t.id}{t.denomination?" — "+t.denomination:""} ({t.contenuActuel} L)</option>)
                        : cuvesCuverie.filter(c=>(parseFloat(c.contenuActuelHL)||0)>0).map(c=><option key={c.id} value={c.id}>{c.nom}{c.notes?" — "+c.notes:""} ({Math.round((parseFloat(c.contenuActuelHL)||0)*100)} L)</option>)
                      }
                    </select>
                    <input type="number" style={s.inp} placeholder="Volume L" value={src.volume} onChange={e=>setAssemblageForm(f=>({...f,sources:f.sources.map((s,j)=>j===i?{...s,volume:e.target.value}:s)}))}/>
                    <button style={{background:"none",border:"none",cursor:"pointer",color:"#cc2222",fontSize:"16px"}} onClick={()=>setAssemblageForm(f=>({...f,sources:f.sources.filter((_,j)=>j!==i)}))}>×</button>
                  </div>
                ))}
                <div style={{fontSize:"12px",color:"#2C3E50",fontWeight:500,textAlign:"right",marginTop:"6px"}}>
                  Total : {assemblageForm.sources.reduce((s,src)=>s+(parseFloat(src.volume)||0),0).toLocaleString()} L
                </div>
              </div>

              {/* Cuve d'assemblage intermediaire */}
              <div style={{background:"#fff8e8",borderRadius:"8px",padding:"12px",border:"0.5px solid #ffc107"}}>
                <div style={{fontWeight:500,color:"#8B6000",fontSize:"13px",marginBottom:"10px"}}>🥃 Cuve d'assemblage (réception)</div>
                <select style={s.sel} value={assemblageForm.cuveAssemblageId} onChange={e=>setAssemblageForm(f=>({...f,cuveAssemblageId:e.target.value}))}>
                  <option value="">Sélectionner la cuve de réception...</option>
                  {cuvesCuverie.map(c=><option key={c.id} value={c.id}>{c.nom}{c.notes?" — "+c.notes:""} ({(parseFloat(c.contenuActuelHL)||0)*100} L)</option>)}
                </select>
                <div style={{fontSize:"11px",color:"#9a7840",marginTop:"6px"}}>Le volume total des sources est d'abord reçu ici, puis réparti vers les destinations ci-dessous.</div>
              </div>

              {/* Destinations */}
              <div style={{background:"#f0f8f4",borderRadius:"8px",padding:"12px"}}>
                <div style={{fontWeight:500,color:"#2C3E50",fontSize:"13px",marginBottom:"10px"}}>Destinations (répartition depuis la cuve d'assemblage)</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px",marginBottom:"10px"}}>
                  <div><span style={s.lbl}>🍾 Cuve tirage</span>
                    <select style={s.sel} value={assemblageForm.destTirageId} onChange={e=>setAssemblageForm(f=>({...f,destTirageId:e.target.value}))}>
                      <option value="">Aucune</option>
                      {cuvesCuverie.filter(c=>c.type!=="bourbes").map(c=><option key={c.id} value={c.id}>{c.nom}{c.notes?" — "+c.notes:""} ({(parseFloat(c.contenuActuelHL)||0)*100} L)</option>)}
                    </select>
                  </div>
                  <div><span style={s.lbl}>Volume tirage (L)</span>
                    <input type="number" style={s.inp} placeholder="ex. 5000" value={assemblageForm.destTirageVol} onChange={e=>setAssemblageForm(f=>({...f,destTirageVol:e.target.value}))}/></div>
                </div>
                <div>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"8px"}}>
                    <span style={{...s.lbl,marginBottom:0}}>🔄 Retours réserve</span>
                    <button style={s.ghostSm} onClick={()=>setAssemblageForm(f=>({...f,destRetours:[...f.destRetours,{id:"",volume:""}]}))}>+ Ajouter</button>
                  </div>
                  {assemblageForm.destRetours.map((dr,i)=>(
                    <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 120px 24px",gap:"8px",marginBottom:"8px",alignItems:"center"}}>
                      <select style={s.sel} value={dr.id} onChange={e=>setAssemblageForm(f=>({...f,destRetours:f.destRetours.map((r,j)=>j===i?{...r,id:e.target.value}:r)}))}>
                        <option value="">Aucun</option>
                        {[...tonneaux.map(t=>({id:t.id,nom:t.id+" "+(t.denomination||""),vol:t.contenuActuel||0})),...cuvesCuverie.map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",vol:(parseFloat(c.contenuActuelHL)||0)*100}))].map(x=><option key={x.id} value={x.id}>{x.nom} — {x.vol} L</option>)}
                      </select>
                      <input type="number" style={s.inp} placeholder="Volume L" value={dr.volume} onChange={e=>setAssemblageForm(f=>({...f,destRetours:f.destRetours.map((r,j)=>j===i?{...r,volume:e.target.value}:r)}))}/>
                      <button style={{background:"none",border:"none",cursor:"pointer",color:"#cc2222",fontSize:"16px"}} onClick={()=>setAssemblageForm(f=>({...f,destRetours:f.destRetours.filter((_,j)=>j!==i)}))}>×</button>
                    </div>
                  ))}
                  <div style={{fontSize:"12px",color:"#2C3E50",fontWeight:500,textAlign:"right"}}>
                    Total retour : {assemblageForm.destRetours.reduce((s,r)=>s+(parseFloat(r.volume)||0),0).toLocaleString()} L
                  </div>
                </div>
                <div style={{marginTop:"12px",borderTop:"0.5px dashed #b4c4b8",paddingTop:"12px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"8px"}}>
                    <span style={{...s.lbl,marginBottom:0}}>🔒 Retours RI</span>
                    <button style={s.ghostSm} onClick={()=>setAssemblageForm(f=>({...f,destRetoursRI:[...(f.destRetoursRI||[{id:"",volume:""}]),{id:"",volume:""}]}))}>+ Ajouter</button>
                  </div>
                  {(assemblageForm.destRetoursRI||[{id:"",volume:""}]).map((dr,i)=>(
                    <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 120px 24px",gap:"8px",marginBottom:"8px",alignItems:"center"}}>
                      <select style={s.sel} value={dr.id} onChange={e=>setAssemblageForm(f=>({...f,destRetoursRI:(f.destRetoursRI||[{id:"",volume:""}]).map((r,j)=>j===i?{...r,id:e.target.value}:r)}))}>
                        <option value="">Aucun</option>
                        {[...tonneaux.map(t=>({id:t.id,nom:t.id+" "+(t.denomination||""),vol:t.contenuActuel||0})),...cuvesCuverie.map(c=>({id:"cuve_"+c.id,nom:c.nom+" (cuve)",vol:(parseFloat(c.contenuActuelHL)||0)*100}))].map(x=><option key={x.id} value={x.id}>{x.nom} — {x.vol} L</option>)}
                      </select>
                      <input type="number" style={s.inp} placeholder="Volume L" value={dr.volume} onChange={e=>setAssemblageForm(f=>({...f,destRetoursRI:(f.destRetoursRI||[{id:"",volume:""}]).map((r,j)=>j===i?{...r,volume:e.target.value}:r)}))}/>
                      <button style={{background:"none",border:"none",cursor:"pointer",color:"#cc2222",fontSize:"16px"}} onClick={()=>setAssemblageForm(f=>({...f,destRetoursRI:(f.destRetoursRI||[{id:"",volume:""}]).filter((_,j)=>j!==i)}))}>×</button>
                    </div>
                  ))}
                  <div style={{fontSize:"11px",color:"#7a6840",marginBottom:"4px"}}>Le volume envoyé en RI est comptabilisé dans "RI actuelle" sur l'accueil.</div>
                  <div style={{fontSize:"12px",color:"#2C3E50",fontWeight:500,textAlign:"right"}}>
                    Total RI : {(assemblageForm.destRetoursRI||[]).reduce((s,r)=>s+(parseFloat(r.volume)||0),0).toLocaleString()} L
                  </div>
                </div>
              </div>

              <div><span style={s.lbl}>Notes</span>
                <textarea style={{...s.inp,height:"60px",resize:"vertical"}} value={assemblageForm.notes} onChange={e=>setAssemblageForm(f=>({...f,notes:e.target.value}))}/></div>

              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowAssemblageForm(false);setEditingAssemblage(null);}}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!assemblageForm.nomCuvee) return alert("Le nom de cuvée est requis.");
                  if(!assemblageForm.sources.some(s=>s.id&&s.volume)) return alert("Ajoutez au moins une source avec un volume.");
                  const sourcesValides = assemblageForm.sources.filter(s=>s.id&&s.volume);
                  const isBioAssemblage = bioEffectifAssemblage(assemblageForm);
                  const oldA = editingAssemblage; // null si creation, sinon assemblage en cours de modification
                  // Nom du vin de chaque fût source au moment de l'assemblage (gardé même quand le fût sera rempli d'un autre vin)
                  const sourcesNommees = assemblageForm.sources.map(src=>{
                    if(src.type==="cuve" || !src.id) return src;
                    const t = tonneaux.find(x=>x.id===src.id);
                    const v = src.vinDenomination || (oldA ? vinDuFutAuJour(src.id, assemblageForm.date) : (t ? [t.denomination, t.millesime].filter(Boolean).join(" · ") : ""));
                    return v ? {...src, vinDenomination:v} : src;
                  });
                  const a = {id: oldA?oldA.id:"asm_"+Date.now(), ...assemblageForm, sources:sourcesNommees, isBio:isBioAssemblage, timestamp: oldA?oldA.timestamp:new Date().toISOString()};
                  const destRetoursValides = (assemblageForm.destRetours||[]).filter(r=>r.id&&r.volume);
                  const destRetoursRIValides = (assemblageForm.destRetoursRI||[]).filter(r=>r.id&&r.volume);
                  const oldSourcesValides = oldA ? (oldA.sources||[]).filter(s=>s.id&&s.volume) : [];
                  const oldDestRetoursValides = oldA ? (oldA.destRetours||[]).filter(r=>r.id&&r.volume) : [];
                  const oldDestRetoursRIValides = oldA ? (oldA.destRetoursRI||[]).filter(r=>r.id&&r.volume) : [];

                  // Futs : on annule les effets de l'ancien assemblage (si edition) ET on applique les nouveaux, en une seule passe
                  const updFuts = tonneaux.map(t=>{
                    let delta = 0;
                    if(oldA) {
                      const oldSrc = oldSourcesValides.filter(s=>(s.type==="tonneau"||s.type==="reserve"||s.type==="ri")&&s.id===t.id).reduce((sum,s)=>sum+(parseFloat(s.volume)||0),0);
                      const oldRetour = oldDestRetoursValides.filter(r=>r.id===t.id&&!r.id.startsWith("cuve_")).reduce((sum,r)=>sum+(parseFloat(r.volume)||0),0);
                      const oldRetourRI = oldDestRetoursRIValides.filter(r=>r.id===t.id&&!r.id.startsWith("cuve_")).reduce((sum,r)=>sum+(parseFloat(r.volume)||0),0);
                      delta += oldSrc - oldRetour - oldRetourRI; // restitue ce qui avait ete pris, retire ce qui avait ete redonne
                    }
                    const volSortie = sourcesValides.filter(s=>(s.type==="tonneau"||s.type==="reserve"||s.type==="ri")&&s.id===t.id).reduce((sum,s)=>sum+(parseFloat(s.volume)||0),0);
                    const volRetourReserve = destRetoursValides.filter(r=>r.id===t.id&&!r.id.startsWith("cuve_")).reduce((sum,r)=>sum+(parseFloat(r.volume)||0),0);
                    const volRetourRI = destRetoursRIValides.filter(r=>r.id===t.id&&!r.id.startsWith("cuve_")).reduce((sum,r)=>sum+(parseFloat(r.volume)||0),0);
                    const volRetour = volRetourReserve + volRetourRI;
                    delta += volRetour - volSortie;
                    if(delta!==0) {
                      const newVol = Math.max(0,(t.contenuActuel||0)+delta);
                      let updated = estVide(newVol) ? viderFut(t) : {...t, contenuActuel:newVol, statut:"actif"};
                      // Si le fut recoit effectivement un retour (net positif) et etait vide/sans appellation,
                      // on renseigne l'appellation et la denomination pour qu'il ne semble pas vide.
                      // RI prioritaire si le fut est cible par un retour RI (correlation avec la section RI de l'accueil).
                      if(volRetour>volSortie && !estVide(newVol) && !updated.appellation) {
                        const appellationCible = volRetourRI>0 ? "ri" : "vins_reserve";
                        updated = {...updated, appellation:appellationCible, denomination:assemblageForm.nomCuvee, millesime:assemblageForm.millesime||updated.millesime, certif:isBioAssemblage?"BIO":updated.certif};
                      }
                      saveTonneau(updated);
                      return updated;
                    }
                    return t;
                  });
                  setTonneaux(updFuts);

                  // Cuves : meme principe, annulation ancien + application nouveau en une seule passe
                  const oldVolTotalSources = oldSourcesValides.reduce((s,src)=>s+(parseFloat(src.volume)||0),0);
                  const oldVolTirage = oldA ? (parseFloat(oldA.destTirageVol)||0) : 0;
                  const oldVolRetourTotal = oldDestRetoursValides.reduce((s,r)=>s+(parseFloat(r.volume)||0),0) + oldDestRetoursRIValides.reduce((s,r)=>s+(parseFloat(r.volume)||0),0);
                  const oldVolNetAssemblage = oldA ? (oldVolTotalSources - oldVolTirage - oldVolRetourTotal) : 0;

                  const volTotalSources = assemblageForm.sources.reduce((s,src)=>s+(parseFloat(src.volume)||0),0);
                  const volTirageR = parseFloat(assemblageForm.destTirageVol)||0;
                  const volRetourTotal = destRetoursValides.reduce((s,r)=>s+(parseFloat(r.volume)||0),0) + destRetoursRIValides.reduce((s,r)=>s+(parseFloat(r.volume)||0),0);
                  const volNetAssemblage = volTotalSources - volTirageR - volRetourTotal; // ce qui reste dans la cuve d'assemblage

                  setCuvesCuverie(prev=>{
                    const upd = prev.map(c=>{
                      let delta = 0;
                      if(oldA) {
                        if(oldA.cuveAssemblageId===c.id) delta -= oldVolNetAssemblage;
                        if(oldA.destTirageId===c.id) delta -= oldVolTirage;
                        oldDestRetoursValides.filter(r=>r.id.startsWith("cuve_")&&r.id.replace("cuve_","")===c.id).forEach(r=>{delta -= parseFloat(r.volume)||0;});
                        oldDestRetoursRIValides.filter(r=>r.id.startsWith("cuve_")&&r.id.replace("cuve_","")===c.id).forEach(r=>{delta -= parseFloat(r.volume)||0;});
                        oldSourcesValides.filter(s=>s.type==="cuve"&&s.id===c.id).forEach(s=>{delta += parseFloat(s.volume)||0;});
                      }
                      if(assemblageForm.cuveAssemblageId===c.id) delta += volNetAssemblage;
                      if(assemblageForm.destTirageId===c.id) delta += volTirageR;
                      destRetoursValides.filter(r=>r.id.startsWith("cuve_")&&r.id.replace("cuve_","")===c.id).forEach(r=>{delta += parseFloat(r.volume)||0;});
                      destRetoursRIValides.filter(r=>r.id.startsWith("cuve_")&&r.id.replace("cuve_","")===c.id).forEach(r=>{delta += parseFloat(r.volume)||0;});
                      sourcesValides.filter(s=>s.type==="cuve"&&s.id===c.id).forEach(s=>{delta -= parseFloat(s.volume)||0;});
                      if(delta!==0) {
                        const isRecoitAssemblage = assemblageForm.cuveAssemblageId===c.id&&volNetAssemblage>0;
                        // Sur la cuve d'assemblage : noter ce qui y est stocke temporairement (cuvee + statut BIO)
                        const noteContenu = isRecoitAssemblage
                          ? `${assemblageForm.nomCuvee}${isBioAssemblage?" 🌿 BIO":""} — assemblé le ${fmt(assemblageForm.date)}`
                          : c.notes;
                        const newHL = (parseFloat(c.contenuActuelHL)||0)+(delta/100);
                        const updated = (!isRecoitAssemblage && delta<0)
                          ? majCuveContenu(c, newHL)
                          : {...c, contenuActuelHL:String(newHL), notes:noteContenu, isBio:isRecoitAssemblage?isBioAssemblage:c.isBio};
                        fbSave("cuvesCuverie",c.id,updated);
                        return updated;
                      }
                      return c;
                    });
                    return upd;
                  });
                  setAssemblages(prev=> oldA ? prev.map(x=>x.id===a.id?a:x) : [a,...prev]);
                  saveAssemblage(a);
                  setShowAssemblageForm(false);
                  setEditingAssemblage(null);
                }}>{editingAssemblage?"Enregistrer les modifications":"Enregistrer"}</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {showReserveRIForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"360px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Réserve RI actuelle</div>
              <button style={s.ghost} onClick={()=>setShowReserveRIForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div><span style={s.lbl}>Volume de réserve (kg)</span>
                <input type="number" style={s.inp} placeholder="86110" value={reserveRI.volumeKg} onChange={e=>setReserveRI({volumeKg:e.target.value})}/>
                <div style={{fontSize:"11px",color:"#9a8870",marginTop:"4px"}}>Saisir le volume total de réserve RI disponible en kg</div>
              </div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowReserveRIForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>setShowReserveRIForm(false)}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}
      {showRendementForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"380px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Rendement autorise</div>
              <button style={s.ghost} onClick={()=>setShowRendementForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Campagne</span>
                  <input type="number" style={s.inp} placeholder="2025" value={rendementForm.annee} onChange={e=>setRendementForm(f=>({...f,annee:e.target.value}))}/></div>
                <div><span style={s.lbl}>Rendement (kg/ha)</span>
                  <input type="number" style={s.inp} placeholder="10000" value={rendementForm.rendementAutorise} onChange={e=>setRendementForm(f=>({...f,rendementAutorise:e.target.value}))}/></div>
                <div><span style={s.lbl}>Surface en production (ha)</span>
                  <input type="number" step="0.0001" style={s.inp} placeholder="ex. 10.1291" value={rendementForm.surface||""} onChange={e=>setRendementForm(f=>({...f,surface:e.target.value}))}/></div>
                <div><span style={s.lbl}>Réserve RI début campagne (kg)</span>
                  <input type="number" style={s.inp} placeholder="ex. 86110" value={rendementForm.reserveRI||""} onChange={e=>setRendementForm(f=>({...f,reserveRI:e.target.value}))}/></div>
              </div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowRendementForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!rendementForm.annee||!rendementForm.rendementAutorise) return alert("Tous les champs sont requis.");
                  const existing = rendementsAnnuels.find(r=>r.annee===rendementForm.annee);
                  if(existing) {
                    const updated = {...existing,...rendementForm,surface:rendementForm.surface||existing.surface,reserveRI:rendementForm.reserveRI||existing.reserveRI};
                    setRendementsAnnuels(prev=>prev.map(r=>r.annee===rendementForm.annee?updated:r));
                    fbSave("rendements",updated.id,updated);
                  } else {
                    const r = {id:"rend_"+Date.now(),...rendementForm,timestamp:new Date().toISOString()};
                    setRendementsAnnuels(prev=>[r,...prev]);
                    fbSave("rendements",r.id,r);
                  }
                  setShowRendementForm(false);
                }}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL VENDANGE == */}
      {showVendangeForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"680px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>{editingVendange?"Modifier l'entree":"Nouvelle entree de vendange"}</div>
              <button style={s.ghost} onClick={()=>{setShowVendangeForm(false);setEditingVendange(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div style={{background:"#eef1f4",borderRadius:"8px",padding:"12px 14px",border:"0.5px solid #b8c4cc"}}>
                <label style={{display:"flex",alignItems:"center",gap:"8px",cursor:"pointer"}}>
                  <input type="checkbox" checked={vendangeForm.presseAilleurs||false} onChange={e=>setVendangeForm(f=>({...f,presseAilleurs:e.target.checked}))} style={{width:"16px",height:"16px",cursor:"pointer"}}/>
                  <span style={{fontSize:"13px",color:"#2C3E50",fontWeight:500}}>Raisins pressés ailleurs (nos raisins, mais pas de marc chez nous)</span>
                </label>
                <div style={{fontSize:"10px",color:"#7a8590",marginTop:"3px",marginLeft:"24px"}}>Compte quand même dans votre rendement/appellation — formulaire simplifié, sans détails de pressurage.</div>
                {vendangeForm.presseAilleurs&&(
                  <div style={{marginTop:"10px",marginLeft:"24px"}}>
                    <span style={s.lbl}>Lieu de pressurage</span>
                    <input style={s.inp} placeholder="ex. Pressoir M. Dupont, Chouilly" value={vendangeForm.lieuPressurage||""} onChange={e=>setVendangeForm(f=>({...f,lieuPressurage:e.target.value}))}/>
                  </div>
                )}
                {(()=>{
                  const idsSel = vendangeForm.parcelleIds&&vendangeForm.parcelleIds.length>0 ? vendangeForm.parcelleIds : (vendangeForm.parcelleId?[vendangeForm.parcelleId]:[]);
                  const parcellesBio = idsSel.length>0 && idsSel.every(id=>parcelles.find(p=>p.id===id)?.certification==="BIO");
                  if(!parcellesBio) return null;
                  return (
                    <label style={{display:"flex",alignItems:"center",gap:"8px",cursor:"pointer",marginTop:"10px",paddingTop:"10px",borderTop:"0.5px dashed #b8c4cc"}}>
                      <input type="checkbox" checked={vendangeForm.declasseNonBio||false} onChange={e=>setVendangeForm(f=>({...f,declasseNonBio:e.target.checked}))} style={{width:"16px",height:"16px",cursor:"pointer"}}/>
                      <span style={{fontSize:"13px",color:"#8B0000",fontWeight:500}}>🚫 Déclasser ce marc en non BIO</span>
                    </label>
                  );
                })()}
              </div>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"10px"}}>Identification</div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                  <div><span style={s.lbl}>Annee *</span>
                    <input type="number" style={s.inp} value={vendangeForm.annee} onChange={e=>setVendangeForm(f=>({...f,annee:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Date *</span>
                    <input type="date" style={s.inp} value={vendangeForm.date} onChange={e=>setVendangeForm(f=>({...f,date:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Heure</span>
                    <input type="time" style={s.inp} value={vendangeForm.heure||""} onChange={e=>setVendangeForm(f=>({...f,heure:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Cuvee creee</span>
                    <input style={s.inp} placeholder="ex. Blanc de Blancs 2025" value={vendangeForm.cuveeCreee||""} onChange={e=>setVendangeForm(f=>({...f,cuveeCreee:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Opérateur *</span>
                    <select style={s.sel} value={vendangeForm.operateur} onChange={e=>setVendangeForm(f=>({...f,operateur:e.target.value}))}>
                      <option value="">Selectionner...</option>
                      {degustateurs.map(d=><option key={d.nom} value={d.nom}>{d.nom}</option>)}
                    </select></div>
                </div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 140px",gap:"12px",marginTop:"10px"}}>
                  <div><span style={s.lbl}>Parcelle(s) *</span>
                    <div style={{border:"0.5px solid #d4c4a0",borderRadius:"6px",padding:"6px",maxHeight:"120px",overflowY:"auto",background:"#fff"}}>
                      {parcelles.length===0&&<div style={{fontSize:"11px",color:"#cc2222"}}>Aucune parcelle.</div>}
                      {parcelles.filter(p=>statutParcelle(p)==="production").map(p=>{
                        const ids = vendangeForm.parcelleIds||[];
                        const checked = ids.includes(p.id)||vendangeForm.parcelleId===p.id;
                        return (
                          <label key={p.id} style={{display:"flex",alignItems:"center",gap:"8px",padding:"3px 4px",cursor:"pointer",borderRadius:"3px",background:checked?"#f5e8cc":"transparent"}}>
                            <input type="checkbox" checked={checked} onChange={e=>{
                              const ids = vendangeForm.parcelleIds||[];
                              const newIds = e.target.checked ? [...ids,p.id] : ids.filter(x=>x!==p.id);
                              setVendangeForm(f=>({...f,parcelleIds:newIds,parcelleId:newIds[0]||""}));
                            }}/>
                            <span style={{fontSize:"12px"}}>{p.nom}{p.cepage?` - ${p.cepage}`:""}{p.surface?` (${p.surface} ha)`:""}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                  {!vendangeForm.presseAilleurs&&<div><span style={s.lbl}>N° Marc</span>
                    <input type="number" style={s.inp} placeholder="ex. 5" value={vendangeForm.numeroMarc||""} onChange={e=>setVendangeForm(f=>({...f,numeroMarc:e.target.value}))}/>
                    <div style={{fontSize:"10px",color:"#9a8870",marginTop:"3px"}}>Suit le tonneau</div>
                  </div>}
                </div>
                {!vendangeForm.presseAilleurs&&<div style={{display:"flex",gap:"20px",marginTop:"12px"}}>
                  <label style={{display:"flex",alignItems:"center",gap:"6px",cursor:"pointer"}}>
                    <input type="checkbox" checked={vendangeForm.typePressoir==="traditionnel"} onChange={()=>setVendangeForm(f=>({...f,typePressoir:f.typePressoir==="traditionnel"?"":"traditionnel"}))} style={{width:"16px",height:"16px",cursor:"pointer"}}/>
                    <span style={{fontSize:"12px",color:"#2C3E50"}}>Pressoir traditionnel</span>
                  </label>
                  <label style={{display:"flex",alignItems:"center",gap:"6px",cursor:"pointer"}}>
                    <input type="checkbox" checked={vendangeForm.typePressoir==="pai"} onChange={()=>setVendangeForm(f=>({...f,typePressoir:f.typePressoir==="pai"?"":"pai"}))} style={{width:"16px",height:"16px",cursor:"pointer"}}/>
                    <span style={{fontSize:"12px",color:"#2C3E50"}}>PAI</span>
                  </label>
                </div>}
              </div>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"10px"}}>Volume et analyses</div>
                <div style={{display:"grid",gridTemplateColumns:vendangeForm.presseAilleurs?"1fr 1fr":"1fr 1fr 1fr 1fr 1fr",gap:"10px"}}>
                  <div><span style={s.lbl}>Volume (HL)</span>
                    <input type="number" style={{...s.inp,fontWeight:500,color:"#2d6a00"}} placeholder="0" value={vendangeForm.volumeHL||""}
                      onChange={e=>{const hl=parseFloat(e.target.value)||0;const kg=hl>0?Math.round(hl/25.5*4000):"";setVendangeForm(f=>({...f,volumeHL:e.target.value,poidsMarcKg:kg?String(kg):f.poidsMarcKg}));}}/></div>
                  <div><span style={s.lbl}>Poids marc (kg)</span>
                    <input type="number" style={{...s.inp,fontWeight:500,color:"#2d6a00"}} placeholder="4000" value={vendangeForm.poidsMarcKg||""}
                      onChange={e=>{const kg=parseFloat(e.target.value)||0;const hl=kg>0?Math.ceil(kg/4000*25.5*100)/100:"";setVendangeForm(f=>({...f,poidsMarcKg:e.target.value,volumeHL:hl?String(hl):f.volumeHL}));}}/></div>
                  {!vendangeForm.presseAilleurs&&<>
                  <div><span style={s.lbl}>Degre pot. (%)</span>
                    <input type="number" step="0.1" style={s.inp} placeholder="0.0" value={vendangeForm.degreePotentiel} onChange={e=>setVendangeForm(f=>({...f,degreePotentiel:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Acidite (g/L)</span>
                    <input type="number" step="0.1" style={s.inp} placeholder="0.0" value={vendangeForm.acidite} onChange={e=>setVendangeForm(f=>({...f,acidite:e.target.value}))}/></div>
                  <div><span style={s.lbl}>SO2 (mg/L)</span>
                    <input type="number" style={s.inp} placeholder="0" value={vendangeForm.so2} onChange={e=>setVendangeForm(f=>({...f,so2:e.target.value}))}/></div>
                  <div><span style={s.lbl}>pH</span>
                    <input type="number" step="0.01" style={s.inp} placeholder="3.10" value={vendangeForm.ph||""} onChange={e=>setVendangeForm(f=>({...f,ph:e.target.value}))}/></div>
                  </>}
                </div>
              </div>
              {!vendangeForm.presseAilleurs&&<div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{marginTop:"10px"}}>
                  <div style={{...s.lbl,marginBottom:"8px"}}>Repartition en cuves</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px",marginBottom:"8px"}}>
                    <div><span style={s.lbl}>Cuve Taille</span>
                      <select style={s.sel} value={vendangeForm.cuveTailleId||""} onChange={e=>setVendangeForm(f=>({...f,cuveTailleId:e.target.value}))}>
                        <option value="">Selectionner...</option>
                        {cuvesCuverie.filter(c=>c.type!=="bourbes"&&(parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)>0).map(c=><option key={c.id} value={c.id}>{c.nom} - {c.type} (dispo: {((parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)).toFixed(1)} HL)</option>)}
                      </select></div>
                    <div><span style={s.lbl}>Volume taille (HL)</span>
                      <input type="number" step="0.1" style={s.inp} placeholder="0" value={vendangeForm.volumeTaille||""} onChange={e=>setVendangeForm(f=>({...f,volumeTaille:e.target.value}))}/></div>
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px"}}>
                    <div><span style={s.lbl}>Cuve Cuvee A</span>
                      <select style={s.sel} value={vendangeForm.cuveCuveeId||""} onChange={e=>setVendangeForm(f=>({...f,cuveCuveeId:e.target.value}))}>
                        <option value="">Selectionner...</option>
                        {cuvesCuverie.filter(c=>c.type!=="bourbes"&&(parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)>0).map(c=><option key={c.id} value={c.id}>{c.nom} - {c.type} (dispo: {((parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)).toFixed(1)} HL)</option>)}
                      </select></div>
                    <div><span style={s.lbl}>Volume cuvee A (HL)</span>
                      <input type="number" step="0.1" style={s.inp} placeholder="0" value={vendangeForm.volumeCuvee||""} onChange={e=>setVendangeForm(f=>({...f,volumeCuvee:e.target.value}))}/></div>
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px",marginTop:"8px"}}>
                    <div><span style={s.lbl}>Cuve Cuvee B</span>
                      <select style={s.sel} value={vendangeForm.cuveCuveeBId||""} onChange={e=>setVendangeForm(f=>({...f,cuveCuveeBId:e.target.value}))}>
                        <option value="">Selectionner...</option>
                        {cuvesCuverie.filter(c=>c.type!=="bourbes"&&(parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)>0).map(c=><option key={c.id} value={c.id}>{c.nom} - {c.type} (dispo: {((parseFloat(c.volumeHL)||0)-(parseFloat(c.contenuActuelHL)||0)).toFixed(1)} HL)</option>)}
                      </select></div>
                    <div><span style={s.lbl}>Volume cuvee B (HL)</span>
                      <input type="number" step="0.1" style={s.inp} placeholder="0" value={vendangeForm.volumeCuveeB||""} onChange={e=>setVendangeForm(f=>({...f,volumeCuveeB:e.target.value}))}/></div>
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"8px",marginTop:"8px",borderTop:"0.5px dashed #d4c4a0",paddingTop:"8px"}}>
                    <div><span style={s.lbl}>Cuve Rebêches (optionnel)</span>
                      <select style={s.sel} value={vendangeForm.cuveBourbesId||""} onChange={e=>setVendangeForm(f=>({...f,cuveBourbesId:e.target.value}))}>
                        <option value="">Aucune</option>
                        {cuvesCuverie.filter(c=>c.type==="bourbes").map(c=><option key={c.id} value={c.id}>{c.nom}</option>)}
                      </select></div>
                    <div><span style={s.lbl}>Volume rebêches (HL)</span>
                      <input type="number" step="0.1" style={s.inp} placeholder="0" value={vendangeForm.volumeBourbes||""} onChange={e=>setVendangeForm(f=>({...f,volumeBourbes:e.target.value}))}/></div>
                  </div>
                </div>
              </div>}
              {<div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"10px"}}>
                  <span style={s.lbl}>Produits ajoutes{vendangeForm.presseAilleurs?" (pressurage chez le prestataire)":""}</span>
                  <button style={s.btnSm} onClick={()=>setShowProduitVendange(true)}>+ Ajouter</button>
                </div>
                {vendangeForm.produitsAjoutes.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucun produit ajoute.</div>}
                {vendangeForm.produitsAjoutes.map((p,i)=>(
                  <div key={p.id} style={{display:"flex",alignItems:"center",gap:"8px",padding:"5px 0",borderBottom:"0.5px solid #ede5d4",fontSize:"12px"}}>
                    <span style={{fontWeight:500,color:"#2C3E50",flex:1}}>{p.nom}</span>
                    {p.dose&&<span style={{color:"#9a8870"}}>{p.dose}</span>}
                    {p.lot&&<span style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"3px",padding:"1px 6px",fontSize:"10px",color:"#2C3E50",fontFamily:"monospace"}}>Lot: {p.lot}</span>}
                    <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4",padding:"2px 6px"}}
                      onClick={()=>setVendangeForm(f=>({...f,produitsAjoutes:f.produitsAjoutes.filter((_,j)=>j!==i)}))}>x</button>
                  </div>
                ))}
                {showProduitVendange&&(
                  <div style={{marginTop:"10px",padding:"10px",background:"#fffdf7",borderRadius:"6px",border:"0.5px solid #d4c4a0"}}>
                    <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr 1fr auto",gap:"8px",alignItems:"end"}}>
                      <div><span style={s.lbl}>Produit *</span>
                        <input style={s.inp} placeholder="SO2, levures..." value={produitVendangeForm.nom} onChange={e=>setProduitVendangeForm(f=>({...f,nom:e.target.value}))}/></div>
                      <div><span style={s.lbl}>Dose</span>
                        <input style={s.inp} placeholder="ex. 5g/hL" value={produitVendangeForm.dose} onChange={e=>setProduitVendangeForm(f=>({...f,dose:e.target.value}))}/></div>
                      <div><span style={s.lbl}>N° Lot</span>
                        <input style={s.inp} placeholder="LOT-..." value={produitVendangeForm.lot} onChange={e=>setProduitVendangeForm(f=>({...f,lot:e.target.value}))}/></div>
                      <div><span style={s.lbl}>Date ajout</span>
                        <input type="date" style={s.inp} value={produitVendangeForm.date} onChange={e=>setProduitVendangeForm(f=>({...f,date:e.target.value}))}/></div>
                      <div style={{display:"flex",gap:"4px"}}>
                        <button style={s.btnSm} onClick={addProduitVendange}>OK</button>
                        <button style={s.ghostSm} onClick={()=>setShowProduitVendange(false)}>x</button>
                      </div>
                    </div>
                  </div>
                )}
              </div>}
              <div><span style={s.lbl}>Note (ex. parcelle réelle si prestataire, état sanitaire...)</span>
                <textarea style={{...s.inp,height:"64px",resize:"vertical"}} placeholder="ex. Pressurage prestataire M. Dupont - parcelle Les Riceys" value={vendangeForm.observations} onChange={e=>setVendangeForm(f=>({...f,observations:e.target.value}))}/></div>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"10px"}}>Destination du marc</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                  <div><span style={s.lbl}>Destination</span>
                    <select style={s.sel} value={vendangeForm.destinationMarc||"maison"} onChange={e=>setVendangeForm(f=>({...f,destinationMarc:e.target.value}))}>
                      <option value="maison">Vinification maison</option>
                      <option value="negoce_total">Vente negoce (total)</option>
                      <option value="negoce_partiel">Vente negoce (partiel)</option>
                      <option value="prestation">Prestation de pressurage</option>
                    </select></div>
                  {(vendangeForm.destinationMarc==="negoce_total"||vendangeForm.destinationMarc==="negoce_partiel")&&(
                    <div><span style={s.lbl}>Négociant *</span>
                      <input style={s.inp} placeholder="ex. Maison Dupont" value={vendangeForm.clientNegoce||""} onChange={e=>setVendangeForm(f=>({...f,clientNegoce:e.target.value}))}/>
                      <div style={{fontSize:"10px",color:"#9a8870",marginTop:"2px"}}>Permet d'exporter un rapport PDF uniquement pour ce négociant.</div></div>
                  )}
                  {(vendangeForm.destinationMarc==="negoce_total"||vendangeForm.destinationMarc==="negoce_partiel")&&(
                    <div><span style={s.lbl}>N° DAE</span>
                      <input style={s.inp} placeholder="DAE-2025-001" value={vendangeForm.numeroDAE||""} onChange={e=>setVendangeForm(f=>({...f,numeroDAE:e.target.value}))}/></div>
                  )}
                  {vendangeForm.destinationMarc==="negoce_partiel"&&(
                    <div><span style={s.lbl}>Kg vendus negoce</span>
                      <input type="number" style={s.inp} placeholder="2000" value={vendangeForm.kgVendusNegoce||""} onChange={e=>setVendangeForm(f=>({...f,kgVendusNegoce:e.target.value}))}/></div>
                  )}
                  {vendangeForm.destinationMarc==="prestation"&&(
                    <div><span style={s.lbl}>Client / Prestataire *</span>
                      <input style={s.inp} placeholder="ex. M. Dupont" value={vendangeForm.clientPrestation||""} onChange={e=>setVendangeForm(f=>({...f,clientPrestation:e.target.value}))}/>
                      <div style={{fontSize:"10px",color:"#9a8870",marginTop:"2px"}}>Permet d'exporter un rapport PDF uniquement pour ce client.</div></div>
                  )}
                </div>
                {(vendangeForm.destinationMarc==="negoce_total"||vendangeForm.destinationMarc==="negoce_partiel")&&(
                  <div style={{marginTop:"10px",padding:"10px",background:"#fff3cd",borderRadius:"6px",border:"0.5px solid #e8c888"}}>
                    <div style={{fontSize:"11px",color:"#c47800",marginBottom:"6px"}}>Ce volume sera sorti definitivement du stock et ne pourra pas etre utilise.</div>
                    <button style={{...s.ghostSm,color:"#c47800",borderColor:"#e8c888"}} onClick={()=>{
                      const kg = vendangeForm.destinationMarc==="negoce_total" ? parseFloat(vendangeForm.poidsMarcKg)||0 : parseFloat(vendangeForm.kgVendusNegoce)||0;
                      const hl = Math.ceil(kg/4000*25.5*100)/100;
                      const mvtId = "negoce_sortie_"+Date.now();
                      const mvt = {id:mvtId, type:"sortie_negoce", date:vendangeForm.date||new Date().toISOString().slice(0,10), kgVendus:kg, volumeHL:hl, numeroDAE:vendangeForm.numeroDAE||"", annee:vendangeForm.annee, notes:"Vente negoce marc", timestamp:new Date().toISOString()};
                      setMouvements(prev=>[mvt,...prev]);
                      fbSave("mouvements", mvtId, mvt);
                      alert("Sortie negoce enregistree: "+kg+" kg / "+hl+" HL");
                    }}>Enregistrer sortie negoce ({Math.ceil((vendangeForm.destinationMarc==="negoce_total"?parseFloat(vendangeForm.poidsMarcKg)||0:parseFloat(vendangeForm.kgVendusNegoce)||0)/4000*25.5*100)/100} HL)</button>
                  </div>
                )}

              </div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowVendangeForm(false);setEditingVendange(null);}}>Annuler</button>
                <button style={s.btn} onClick={submitVendange}>{editingVendange?"Sauvegarder":"Enregistrer l'apport"}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL STOCK PRODUIT == */}
      {showStockProdForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"580px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingStockProd?"Modifier le produit":"Nouveau produit"}</div>
              <button style={s.ghost} onClick={()=>{setShowStockProdForm(false);setEditingStockProd(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Nom commercial *</span>
                   <input style={s.inp} placeholder="ex. Bouillie Bordelaise RSR..." value={produitForm.nom} onChange={e=>setProduitForm(f=>({...f,nom:e.target.value}))}/></div>
                <div><span style={s.lbl}>N° AMM</span>
                   <input style={s.inp} placeholder="ex. 9800474" value={produitForm.nAmm||""} onChange={e=>setProduitForm(f=>({...f,nAmm:e.target.value}))}/></div>
              </div>
              {(()=>{
                const PA = [
                  ["Cuivre","traitement"],["Soufre","traitement"],["Pyrethrine","traitement"],["Bicarbonate","traitement"],["Autre","traitement"],
                  ["Azote","amendement"],
                  ["Preparation biodynamique","biodynamie"],
                ];
                const paActuel = produitForm.categorie==="amendement" ? "Azote" : produitForm.categorie==="biodynamie" ? "Preparation biodynamique" : (produitForm.substanceActive||"Cuivre");
                const dest = {traitement:"🛡️ Traitements",amendement:"🌱 Amendements",biodynamie:"✨ Biodynamie"}[produitForm.categorie||"traitement"];
                return (
                  <div>
                    <span style={s.lbl}>Principe actif</span>
                    <select style={s.sel} value={paActuel} onChange={e=>{
                      const pa=e.target.value; const cat=(PA.find(x=>x[0]===pa)||[])[1]||"traitement";
                      setProduitForm(f=>({...f,substanceActive:pa,categorie:cat}));
                    }}>
                      <optgroup label="Traitements (cuivre)">
                        {PA.filter(x=>x[1]==="traitement").map(([pa])=><option key={pa} value={pa}>{pa}</option>)}
                      </optgroup>
                      <optgroup label="Amendements (azote)">
                        <option value="Azote">Azote</option>
                      </optgroup>
                      <optgroup label="Biodynamie">
                        <option value="Preparation biodynamique">Préparation biodynamique</option>
                      </optgroup>
                    </select>
                    <div style={{fontSize:"10px",color:"#7a6840",marginTop:"3px"}}>Ce produit apparaîtra dans : <strong>{dest}</strong></div>
                  </div>
                );
              })()}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:"12px"}}>
                {(produitForm.categorie||"traitement")==="traitement"&&(produitForm.substanceActive||"Cuivre")==="Cuivre"&&(
                  <div style={{gridColumn:"span 2"}}><span style={s.lbl}>Teneur Cu (g/kg ou g/L)</span>
                    <input type="number" step="1" style={s.inp} placeholder="ex. 200" value={produitForm.teneurCuivre||""} onChange={e=>setProduitForm(f=>({...f,teneurCuivre:e.target.value}))}/>
                    {produitForm.teneurCuivre&&<div style={{fontSize:"10px",color:"#c47800",marginTop:"2px"}}>= {Math.round(parseFloat(produitForm.teneurCuivre)/10)}% de cuivre</div>}
                  </div>
                )}
                {produitForm.categorie==="amendement"&&(
                  <div style={{gridColumn:"span 2"}}><span style={s.lbl}>Teneur en azote (% N)</span>
                    <input type="number" step="0.1" style={s.inp} placeholder="ex. 6" value={produitForm.teneurAzote||""} onChange={e=>setProduitForm(f=>({...f,teneurAzote:e.target.value}))}/>
                    {produitForm.teneurAzote&&<div style={{fontSize:"10px",color:"#2d6a00",marginTop:"2px"}}>= {produitForm.teneurAzote} kg N pour 100 kg de produit</div>}
                  </div>
                )}
                <div><span style={s.lbl}>Unite</span>
                  <select style={s.sel} value={produitForm.unite||"kg"} onChange={e=>setProduitForm(f=>({...f,unite:e.target.value}))}>
                    <option value="kg">kg</option><option value="L">L</option><option value="g">g</option>
                  </select></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Stock actuel ({produitForm.unite||"kg"})</span>
                   <input type="number" step="0.1" style={s.inp} placeholder="0" value={produitForm.stockActuel||""} onChange={e=>setProduitForm(f=>({...f,stockActuel:e.target.value}))}/></div>
                <div><span style={s.lbl}>Fournisseur</span>
                   <input style={s.inp} placeholder="ex. Nufarm..." value={produitForm.fournisseur||""} onChange={e=>setProduitForm(f=>({...f,fournisseur:e.target.value}))}/></div>
                <div><span style={s.lbl}>Observations</span>
                   <input style={s.inp} placeholder="Notes..." value={produitForm.observations||""} onChange={e=>setProduitForm(f=>({...f,observations:e.target.value}))}/></div>
              </div>
              {parseFloat(produitForm.teneurCuivre)>0&&(
                <div style={{background:"#E8E0D0",borderRadius:"6px",padding:"10px 14px",fontSize:"12px",color:"#2C3E50"}}>
                  <strong>Exemple :</strong> 500g/ha x 9ha = 4500g produit x {Math.round(parseFloat(produitForm.teneurCuivre)/10)}% = <strong>{Math.round(500*(parseFloat(produitForm.teneurCuivre)/1000)*9)}g de cuivre total</strong>
                </div>
              )}
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowStockProdForm(false);setEditingStockProd(null);}}>Annuler</button>
                <button style={s.btn} onClick={submitStockProduit}>{editingStockProd?"Sauvegarder":"Enregistrer"}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL BIODYNAMIE == */}
      {showBiodyForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"500px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingBiody?"Modifier le passage":"Nouveau passage biodynamique"}</div>
              <button style={s.ghost} onClick={()=>{setShowBiodyForm(false);setEditingBiody(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Campagne</span>
                  <input type="number" style={s.inp} value={biodyForm.campagne} onChange={e=>setBiodyForm(f=>({...f,campagne:e.target.value}))}/></div>
                <div><span style={s.lbl}>Date *</span>
                  <input type="date" style={s.inp} value={biodyForm.date} onChange={e=>setBiodyForm(f=>({...f,date:e.target.value}))}/></div>
                <div><span style={s.lbl}>Surface</span>
                  <input style={s.inp} placeholder="ex. 9.90 ha" value={biodyForm.surface} onChange={e=>setBiodyForm(f=>({...f,surface:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>Produit *</span>
                <select style={s.sel} value={biodyForm.produit} onChange={e=>setBiodyForm(f=>({...f,produit:e.target.value}))}>
                  <option value="">Selectionner...</option>
                  <option value="500 P">500 P (Bouse de corne)</option>
                  <option value="501">501 (Silice de corne)</option>
                  <option value="Prele de Paques">Prele de Paques</option>
                  <option value="Silice">Silice</option>
                  {stockProduits.filter(sp=>sp.categorie==="biodynamie").map(sp=><option key={sp.id} value={sp.nom}>{sp.nom}</option>)}
                  <option value="Autre">Autre</option>
                </select></div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 120px 1fr",gap:"12px",alignItems:"end"}}>
                <div><span style={s.lbl}>Dose par hectare</span>
                  <input type="number" step="0.001" style={s.inp} placeholder="ex. 100" value={biodyForm.dose||""} onChange={e=>setBiodyForm(f=>({...f,dose:e.target.value}))}/></div>
                <div><span style={s.lbl}>Unité</span>
                  <select style={s.sel} value={biodyForm.unite||"g"} onChange={e=>setBiodyForm(f=>({...f,unite:e.target.value}))}>
                    <option value="g">g/ha</option><option value="kg">kg/ha</option><option value="mL">mL/ha</option><option value="L">L/ha</option>
                  </select></div>
                <div style={{fontSize:"12px",color:"#2d6a00",paddingBottom:"8px"}}>
                  {quantiteTotaleProduit({dose:biodyForm.dose,unite:biodyForm.unite||"g"}, biodyForm.surface) ? `Quantité totale : ${quantiteTotaleProduit({dose:biodyForm.dose,unite:biodyForm.unite||"g"}, biodyForm.surface)}` : ""}
                </div>
              </div>
              <div><span style={s.lbl}>Observations</span>
                <textarea style={{...s.inp,height:"60px",resize:"vertical"}} value={biodyForm.observations} onChange={e=>setBiodyForm(f=>({...f,observations:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowBiodyForm(false);setEditingBiody(null);}}>Annuler</button>
                <button style={s.btn} onClick={submitBiody}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL AMENDEMENT == */}
      {showAmendForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"580px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>{editingAmend?"Modifier l'amendement":"Nouvel amendement"}</div>
              <button style={s.ghost} onClick={()=>{setShowAmendForm(false);setEditingAmend(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Campagne</span>
                  <input type="number" style={s.inp} value={amendForm.campagne} onChange={e=>setAmendForm(f=>({...f,campagne:e.target.value}))}/></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Surface (ha)</span>
                  <input type="number" step="0.001" style={s.inp} placeholder="ex. 0.318" value={amendForm.surface} onChange={e=>{
                    const surface=e.target.value;
                    const teneur=parseFloat(amendForm.teneurAzote)||0;
                    const qte=parseFloat((amendForm.quantite||"").replace(/[^0-9.]/g,""))||0;
                    const nTotal = teneur>0 ? Math.round(qte*(teneur/100)*100)/100 : amendForm.nTotal;
                    const nParHa = teneur>0 && parseFloat(surface)>0 ? Math.round((nTotal/parseFloat(surface))*100)/100 : amendForm.nParHa;
                    setAmendForm(f=>({...f,surface,nTotal:String(nTotal),nParHa:String(nParHa)}));
                  }}/></div>
                <div><span style={s.lbl}>Produit</span>
                  <select style={s.sel} value={amendForm.produit} onChange={e=>{
                    const nom=e.target.value;
                    const sp=stockProduits.find(x=>x.nom===nom&&x.categorie==="amendement");
                    const teneur = sp?parseFloat(sp.teneurAzote)||0:0;
                    const qte=parseFloat((amendForm.quantite||"").replace(/[^0-9.]/g,""))||0;
                    const surf=parseFloat(amendForm.surface)||0;
                    const nTotal = teneur>0 ? Math.round(qte*(teneur/100)*100)/100 : amendForm.nTotal;
                    const nParHa = teneur>0 && surf>0 ? Math.round((nTotal/surf)*100)/100 : amendForm.nParHa;
                    setAmendForm(f=>({...f,produit:nom,teneurAzote:String(teneur),nTotal:String(nTotal),nParHa:String(nParHa)}));
                  }}>
                    <option value="">Selectionner...</option>
                    {stockProduits.filter(sp=>sp.categorie==="amendement").map(sp=><option key={sp.id} value={sp.nom}>{sp.nom}{parseFloat(sp.teneurAzote)>0?" ("+sp.teneurAzote+"% N)":""}</option>)}
                    <option value="Autre">Autre (non lie au stock)</option>
                  </select></div>
                <div><span style={s.lbl}>Quantite ({(()=>{const sp=stockProduits.find(x=>x.nom===amendForm.produit);return sp?.unite||"kg";})()})</span>
                  <input style={s.inp} placeholder="ex. 324.5" value={amendForm.quantite} onChange={e=>{
                    const quantite=e.target.value;
                    const teneur=parseFloat(amendForm.teneurAzote)||0;
                    const qte=parseFloat(quantite.replace(/[^0-9.]/g,""))||0;
                    const surf=parseFloat(amendForm.surface)||0;
                    const nTotal = teneur>0 ? Math.round(qte*(teneur/100)*100)/100 : amendForm.nTotal;
                    const nParHa = teneur>0 && surf>0 ? Math.round((nTotal/surf)*100)/100 : amendForm.nParHa;
                    setAmendForm(f=>({...f,quantite,nTotal:String(nTotal),nParHa:String(nParHa)}));
                  }}/></div>
              </div>
              {parseFloat(amendForm.teneurAzote)>0&&(
                <div style={{background:"#E8F0DC",borderRadius:"6px",padding:"10px 14px",fontSize:"12px",color:"#2d6a00"}}>
                  <strong>Calcul auto :</strong> {amendForm.quantite||0} x {amendForm.teneurAzote}% N = <strong>{amendForm.nTotal||0} kg N total</strong>{amendForm.surface?` / ${amendForm.surface} ha = ${amendForm.nParHa||0} kg N/ha`:""}
                </div>
              )}
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>N total (kg) {parseFloat(amendForm.teneurAzote)>0&&<span style={{fontSize:"10px",color:"#2d6a00"}}>(auto)</span>}</span>
                  <input type="number" step="0.01" style={s.inp} value={amendForm.nTotal} onChange={e=>setAmendForm(f=>({...f,nTotal:e.target.value}))} disabled={parseFloat(amendForm.teneurAzote)>0}/></div>
                <div><span style={s.lbl}>N / ha {parseFloat(amendForm.teneurAzote)>0&&<span style={{fontSize:"10px",color:"#2d6a00"}}>(auto)</span>}</span>
                  <input type="number" step="0.01" style={s.inp} value={amendForm.nParHa} onChange={e=>setAmendForm(f=>({...f,nParHa:e.target.value}))} disabled={parseFloat(amendForm.teneurAzote)>0}/></div>
              </div>
              <div><span style={s.lbl}>Observations</span>
                <textarea style={{...s.inp,height:"58px",resize:"vertical"}} value={amendForm.observations} onChange={e=>setAmendForm(f=>({...f,observations:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowAmendForm(false);setEditingAmend(null);}}>Annuler</button>
                <button style={s.btn} onClick={submitAmend}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL TRAITEMENT == */}
      {showTraitForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"620px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>{editingTrait?"Modifier le traitement":"Nouveau traitement"}</div>
              <button style={s.ghost} onClick={()=>{setShowTraitForm(false);setEditingTrait(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))",gap:"12px"}}>
                <div><span style={s.lbl}>Campagne *</span>
                  <input type="number" style={s.inp} placeholder="2026" value={traitForm.campagne} onChange={e=>setTraitForm(f=>({...f,campagne:e.target.value}))}/></div>
                <div><span style={s.lbl}>N° traitement</span>
                  <input style={s.inp} placeholder="ex. 7" value={traitForm.numero} onChange={e=>setTraitForm(f=>({...f,numero:e.target.value}))}/></div>
                <div><span style={s.lbl}>Date *</span>
                  <input type="date" style={s.inp} value={traitForm.date} onChange={e=>setTraitForm(f=>({...f,date:e.target.value}))}/></div>
                <div><span style={s.lbl}>Surface (ha)</span>
                  <input style={s.inp} placeholder="ex. 8.68 ha" value={traitForm.surface} onChange={e=>setTraitForm(f=>({...f,surface:e.target.value}))}/></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Cu total (g/ha) - auto si vide</span>
                  <input type="number" style={s.inp}
                    placeholder={String(traitForm.produits.reduce((s,p)=>s+(parseFloat(p.cuivre)||0),0)||"ex. 300")}
                    value={traitForm.cuivreTotal}
                    onChange={e=>setTraitForm(f=>({...f,cuivreTotal:e.target.value}))}/></div>
                <div><span style={s.lbl}>Operateur</span>
                  <select style={s.sel} value={traitForm.operateur} onChange={e=>setTraitForm(f=>({...f,operateur:e.target.value}))}>
                    <option value="">Selectionner...</option>
                    {degustateurs.map(d=><option key={d.nom} value={d.nom}>{d.nom}</option>)}
                  </select></div>
              </div>

              {/* Produits */}
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"12px",border:"0.5px solid #d4c4a0"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"8px"}}>
                  <span style={s.lbl}>Produits utilises</span>
                  <button style={s.btnSm} onClick={()=>setShowTraitProduit(true)}>+ Ajouter</button>
                </div>
                {traitForm.produits.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucun produit.</div>}
                {traitForm.produits.map((p,i)=>(
                  <div key={p.id||i} style={{display:"flex",alignItems:"center",gap:"8px",padding:"5px 0",borderBottom:"0.5px solid #ede5d4",fontSize:"12px"}}>
                    <span style={{background:p.matiereActive==="Cuivre"?"#E8E0D0":p.matiereActive==="Soufre"?"#e6f0fb":"#ede5d4",color:p.matiereActive==="Cuivre"?"#2C3E50":"#185FA5",borderRadius:"3px",padding:"1px 6px",fontSize:"10px",fontFamily:"monospace"}}>{p.matiereActive||"-"}</span>
                    <span style={{fontWeight:500,color:"#1a1205",flex:1}}>{p.nom}</span>
                    <span style={{color:"#9a8870",fontSize:"11px"}}>{p.dose}</span>
                    {(parseFloat(p.cuivre)||0)>0&&<span style={{color:"#c47800",fontFamily:"monospace",fontSize:"11px",fontWeight:500}}>{p.cuivre}g Cu/ha</span>}
                    <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4",padding:"2px 5px"}}
                      onClick={()=>setTraitForm(f=>({...f,produits:f.produits.filter((_,j)=>j!==i)}))}>x</button>
                  </div>
                ))}
                {/* Total cuivre calcule */}
                {traitForm.produits.some(p=>(parseFloat(p.cuivre)||0)>0)&&(
                  <div style={{marginTop:"8px",padding:"8px 10px",background:"#E8E0D0",borderRadius:"5px",display:"flex",gap:"16px",flexWrap:"wrap",fontSize:"12px"}}>
                    <span style={{color:"#2C3E50",fontWeight:500}}>Total cuivre :</span>
                    <span style={{color:"#c47800",fontFamily:"monospace",fontWeight:500}}>
                      {traitForm.produits.reduce((s,p)=>s+(parseFloat(p.cuivre)||0),0)} g/ha
                    </span>
                    {traitForm.surface&&(
                      <span style={{color:"#2C3E50",fontFamily:"monospace"}}>
                        sur {traitForm.surface} = {Math.round(traitForm.produits.reduce((s,p)=>s+(parseFloat(p.cuivre)||0),0)*(parseFloat(traitForm.surface)||0))} g total
                      </span>
                    )}
                  </div>
                )}
                {showTraitProduit&&(
                  <div style={{marginTop:"10px",padding:"12px",background:"#fffdf7",borderRadius:"6px",border:"0.5px solid #d4c4a0"}}>
                    <div style={{...s.lbl,marginBottom:"8px"}}>Depuis le stock produits :</div>
                    {stockProduits.length>0&&(
                      <div style={{display:"flex",gap:"5px",flexWrap:"wrap",marginBottom:"10px"}}>
                        {stockProduits.filter(sp=>(sp.categorie||"traitement")==="traitement").map((sp,i)=>(
                          <button key={i} style={{background:"#F0EDE8",border:"0.5px solid #d4c4a0",borderRadius:"4px",padding:"4px 8px",fontSize:"10px",cursor:"pointer",color:"#2C3E50",fontFamily:"monospace"}}
                            onClick={()=>setTraitProduit(f=>({...f,
                              nom:sp.nom,
                              matiereActive:sp.substanceActive||sp.matiereActive||"Cuivre",
                              teneurCuivre:String(parseFloat(sp.teneurCuivre)||0),
                              unite:sp.unite||"kg",
                              cuivre:"",  // sera calcule depuis dose*teneur
                            }))}>
                            <span style={{background:(sp.substanceActive||sp.matiereActive)==="Cuivre"?"#E8E0D0":"#e6f0fb",color:(sp.substanceActive||sp.matiereActive)==="Cuivre"?"#2C3E50":"#185FA5",borderRadius:"2px",padding:"0 3px",fontSize:"9px",marginRight:"3px"}}>{sp.substanceActive||sp.matiereActive}</span>
                            {sp.nom}
                          </button>
                        ))}
                      </div>
                    )}
                    <div style={{display:"grid",gridTemplateColumns:"1fr 80px 80px 1fr auto",gap:"8px",alignItems:"end"}}>
                      <div><span style={s.lbl}>Produit *</span>
                        <input style={s.inp} placeholder="Bouillie Bordelaise..." value={traitProduit.nom} onChange={e=>setTraitProduit(f=>({...f,nom:e.target.value}))}/></div>
                      <div><span style={s.lbl}>Dose /ha</span>
                        <input type="number" step="0.001" style={s.inp} placeholder="ex. 0.5" value={traitProduit.dose}
                          onChange={e=>{
                            const d=e.target.value;
                            const t=parseFloat(traitProduit.teneurCuivre)||0;
                            const cu = t>0 ? Math.round(parseFloat(d)*t) : parseFloat(traitProduit.cuivre)||0;
                            setTraitProduit(f=>({...f,dose:d,cuivre:t>0?String(cu):f.cuivre}));
                          }}/></div>
                      <div><span style={s.lbl}>Unite</span>
                        <select style={s.sel} value={traitProduit.unite||"kg"} onChange={e=>setTraitProduit(f=>({...f,unite:e.target.value}))}>
                          <option value="kg">kg</option><option value="L">L</option><option value="g">g</option>
                        </select></div>
                      <div>
                        <span style={s.lbl}>Cu calcule (g/ha)</span>
                        <input type="number" step="1" style={{...s.inp,background:parseFloat(traitProduit.teneurCuivre)>0?"#F0EDE8":"white"}}
                          placeholder="auto ou manuel"
                          value={traitProduit.cuivre}
                          onChange={e=>setTraitProduit(f=>({...f,cuivre:e.target.value}))}/>
                        {traitProduit.dose&&traitProduit.teneurCuivre&&(
                          <div style={{fontSize:"10px",color:"#c47800",marginTop:"2px",fontFamily:"monospace"}}>
                            {traitProduit.dose}kg x {traitProduit.teneurCuivre}g/kg = {Math.round(parseFloat(traitProduit.dose)*parseFloat(traitProduit.teneurCuivre))}g Cu/ha
                            {traitForm.surface&&` x ${traitForm.surface}ha = ${Math.round(parseFloat(traitProduit.dose)*parseFloat(traitProduit.teneurCuivre)*parseFloat(traitForm.surface))}g total`}
                          </div>
                        )}
                      </div>
                      <div style={{display:"flex",gap:"4px",alignItems:"flex-end",paddingBottom:"2px"}}>
                        <button style={s.btnSm} onClick={addTraitProduit}>OK</button>
                        <button style={s.ghostSm} onClick={()=>setShowTraitProduit(false)}>x</button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div><span style={s.lbl}>Observations</span>
                <textarea style={{...s.inp,height:"60px",resize:"vertical"}} placeholder="Conditions meteorologiques, evenements..." value={traitForm.observations} onChange={e=>setTraitForm(f=>({...f,observations:e.target.value}))}/></div>

              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowTraitForm(false);setEditingTrait(null);}}>Annuler</button>
                <button style={s.btn} onClick={submitTraitement}>{editingTrait?"Sauvegarder":"Enregistrer"}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL DEGORGEMENT == */}
      {showDegorgeForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"680px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>{editingDegorge?"Modifier le mouvement":"Nouveau mouvement de lot"}</div>
              <button style={s.ghost} onClick={()=>{setShowDegorgeForm(false);setEditingDegorge(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                <div><span style={s.lbl}>Lot *</span>
                  <select style={s.sel} value={degorgeForm.lotId} onChange={e=>setDegorgeForm(f=>({...f,lotId:e.target.value}))}>
                    <option value="">Selectionner un lot...</option>
                    {getLots().map(l=>(
                      <option key={l.id} value={l.id}>{l.cuvee} {l.millesime} - {l.formatLabel} ({l.qteActuelle} btl) {l.lot?`[${l.lot}]`:""}</option>
                    ))}
                  </select></div>
                <div><span style={s.lbl}>Date *</span>
                  <input type="date" style={s.inp} value={degorgeForm.date} onChange={e=>setDegorgeForm(f=>({...f,date:e.target.value}))}/></div>
                <div><span style={s.lbl}>Operateur *</span>
                  <select style={s.sel} value={degorgeForm.operateur} onChange={e=>setDegorgeForm(f=>({...f,operateur:e.target.value}))}>
                    <option value="">Selectionner...</option>
                    {degustateurs.map(d=><option key={d.nom} value={d.nom}>{d.nom}</option>)}
                  </select></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Nouveau statut *</span>
                  <select style={s.sel} value={degorgeForm.statut} onChange={e=>setDegorgeForm(f=>({...f,statut:e.target.value}))}>
                    {STATUTS_BOUTEILLES.map(st=><option key={st} value={st}>{st}</option>)}
                  </select></div>
                <div><span style={s.lbl}>Deplacement vers</span>
                  <select style={s.sel} value={degorgeForm.lieuArrivee} onChange={e=>setDegorgeForm(f=>({...f,lieuArrivee:e.target.value}))}>
                    {LIEUX_STOCK.map(l=><option key={l} value={l}>{l}</option>)}
                  </select></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                <div><span style={s.lbl}>Dosage (g/L)</span>
                  <input type="number" step="0.1" style={s.inp} placeholder="ex. 8.5" value={degorgeForm.dosageLiqueur} onChange={e=>setDegorgeForm(f=>({...f,dosageLiqueur:e.target.value}))}/></div>
                <div><span style={s.lbl}>Description liqueur</span>
                  <input style={s.inp} placeholder="ex. Brut, Demi-sec..." value={degorgeForm.descriptionDosage} onChange={e=>setDegorgeForm(f=>({...f,descriptionDosage:e.target.value}))}/></div>
                <div><span style={s.lbl}>Quantite a deplacer</span>
                  <input type="number" style={s.inp} placeholder="Tout le lot" value={degorgeForm.qte} onChange={e=>setDegorgeForm(f=>({...f,qte:e.target.value}))}/></div>
                <div><span style={s.lbl}>Pertes (bouteilles)</span>
                  <input type="number" style={s.inp} placeholder="0" value={degorgeForm.pertes} onChange={e=>setDegorgeForm(f=>({...f,pertes:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>Notes</span>
                <textarea style={{...s.inp,height:"58px",resize:"vertical"}} value={degorgeForm.notes} onChange={e=>setDegorgeForm(f=>({...f,notes:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowDegorgeForm(false);setEditingDegorge(null);}}>Annuler</button>
                <button style={s.btn} onClick={submitDegorgement}>{editingDegorge?"Sauvegarder":"Enregistrer"}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL SORTIE STOCK == */}
      {showSortieForm&&(()=>{
        const lotSortie = stockBouteilles.find(l=>l.id===sortieForm.lotId);
        return (
          <div style={s.modal}>
            <div style={{...s.modalBox,width:"440px"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
                <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Sortie de stock / Vente</div>
                <button style={s.ghost} onClick={()=>setShowSortieForm(false)}>x</button>
              </div>
              <div style={{...s.card,marginBottom:"16px",padding:"12px",background:"#F0EDE8"}}>
                <div style={{fontWeight:500,color:"#1a1205"}}>{sortieForm.cuvee} {sortieForm.millesime}</div>
                <div style={{fontSize:"12px",color:"#9a8870"}}>{sortieForm.format} - Stock actuel: <strong>{sortieForm.qteMax}</strong> btl</div>
              </div>
              <div style={{display:"grid",gap:"12px"}}>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                  <div><span style={s.lbl}>Date *</span>
                    <input type="date" style={s.inp} value={sortieForm.date} onChange={e=>setSortieForm(f=>({...f,date:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Quantite sortie *</span>
                    <input type="number" style={s.inp} placeholder={"max "+sortieForm.qteMax} value={sortieForm.qte} onChange={e=>setSortieForm(f=>({...f,qte:e.target.value}))}/></div>
                </div>
                <div><span style={s.lbl}>Notes</span>
                  <input style={s.inp} placeholder="ex. Vente directe, Restaurant..." value={sortieForm.notes} onChange={e=>setSortieForm(f=>({...f,notes:e.target.value}))}/></div>
                <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                  <button style={s.ghost} onClick={()=>setShowSortieForm(false)}>Annuler</button>
                  <button style={s.btn} onClick={()=>{
                    const qte = parseInt(sortieForm.qte)||0;
                    if(!sortieForm.date) return alert("Date requise.");
                    if(qte<=0) return alert("Quantite invalide.");
                    if(qte>sortieForm.qteMax) return alert("Quantite superieure au stock disponible ("+sortieForm.qteMax+" btl).");
                    // Deduire des lots fusionnes proportionnellement
                    const ids = sortieForm._ids||[sortieForm.lotId];
                    let remaining = qte;
                    const updates = [];
                    ids.forEach(id=>{
                      const lot = stockBouteilles.find(x=>x.id===id);
                      if(lot && remaining>0) {
                        const deduit = Math.min(remaining, lot.qteActuelle||0);
                        updates.push({...lot, qteActuelle:(lot.qteActuelle||0)-deduit});
                        remaining -= deduit;
                      }
                    });
                    setStockBouteilles(prev=>prev.map(x=>{const u=updates.find(u=>u.id===x.id);return u||x;}));
                    updates.forEach(u=>fbSave("stockBouteilles",u.id,u));
                    const sortie = {id:"sortie_"+Date.now(), type:"sortie", lotId:sortieForm.lotId, cuvee:lotSortie.cuvee+" "+lotSortie.millesime, statut:lotSortie.statut, format:lotSortie.format, date:sortieForm.date, qte, notes:sortieForm.notes, timestamp:new Date().toISOString()};
                    setClotures(prev=>[sortie,...prev]);
                    fbSave("clotures", sortie.id, sortie);
                    setShowSortieForm(false);
                    setSortieForm({lotId:"",date:new Date().toISOString().slice(0,10),qte:"",notes:""});
                  }}>Enregistrer la sortie</button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* == MODAL COIFFES == */}
      {showCoiffesForm&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"400px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Achat coiffes</div>
              <button style={s.ghost} onClick={()=>setShowCoiffesForm(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Type</span>
                  <select style={s.sel} value={coiffesForm.type} onChange={e=>setCoiffesForm(f=>({...f,type:e.target.value}))}>
                    <option value="CRD">CRD 75cl</option>
                    <option value="CRD Magnum">CRD Magnum</option>
                    <option value="CRD Jeroboam">CRD Jeroboam</option>
                    <option value="Export">Export 75cl / Magnum</option>
                    <option value="Export Jeroboam">Export Jeroboam</option>
                    <option value="Vignette CRD Coteaux">Vignette CRD Coteaux</option>
                    <option value="Neutre 50cl">Neutre 50cl (Ratafia)</option>
                    <option value="Neutre 3L">Neutre 3L (Ratafia)</option>
                  </select></div>
                <div><span style={s.lbl}>Date</span>
                  <input type="date" style={s.inp} value={coiffesForm.date||new Date().toISOString().slice(0,10)} onChange={e=>setCoiffesForm(f=>({...f,date:e.target.value}))}/></div>
              </div>
              <div><span style={s.lbl}>Quantite</span>
                <input type="number" style={s.inp} placeholder="ex. 5000" value={coiffesForm.qte} onChange={e=>setCoiffesForm(f=>({...f,qte:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowCoiffesForm(false)}>Annuler</button>
                <button style={s.btn} onClick={()=>{
                  if(!coiffesForm.qte) return alert("Quantite requise.");
                  const c={id:"coiffe_"+Date.now(),...coiffesForm,operation:"achat",date:coiffesForm.date||new Date().toISOString().slice(0,10),timestamp:new Date().toISOString()};
                  setCoiffesStock(prev=>[c,...prev]);
                  fbSave("coiffes",c.id,c);
                  setCoiffesForm({type:"CRD",qte:"",date:new Date().toISOString().slice(0,10)});
                  setShowCoiffesForm(false);
                }}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL MODIFIER LOT == */}
      {editingLot && lotEditForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"480px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>Modifier le lot</div>
              <button style={s.ghost} onClick={()=>{setEditingLot(null);setLotEditForm(null);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"12px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Cuvée *</span>
                  <input style={s.inp} value={lotEditForm.cuvee} onChange={e=>setLotEditForm(f=>({...f,cuvee:e.target.value}))}/></div>
                <div><span style={s.lbl}>Millésime</span>
                  <input style={s.inp} value={lotEditForm.millesime} onChange={e=>setLotEditForm(f=>({...f,millesime:e.target.value}))}/></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>N° de lot</span>
                  <input style={s.inp} value={lotEditForm.lot} onChange={e=>setLotEditForm(f=>({...f,lot:e.target.value}))}/></div>
                <div><span style={s.lbl}>Date de tirage</span>
                  <input type="date" style={s.inp} value={lotEditForm.dateTirage} onChange={e=>setLotEditForm(f=>({...f,dateTirage:e.target.value}))}/></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Statut</span>
                  <select style={s.sel} value={lotEditForm.statut} onChange={e=>setLotEditForm(f=>({...f,statut:e.target.value}))}>
                    {[...TOUS_STATUTS_POSSIBLES,"Passage 15 mois (commercialisable)"].map(st=><option key={st} value={st}>{st}</option>)}
                  </select></div>
                <div><span style={s.lbl}>Lieu</span>
                  <select style={s.sel} value={lotEditForm.lieu} onChange={e=>setLotEditForm(f=>({...f,lieu:e.target.value}))}>
                    {LIEUX_STOCK.map(l=><option key={l} value={l}>{l}</option>)}
                  </select></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Quantité actuelle *</span>
                  <input type="number" style={s.inp} value={lotEditForm.qteActuelle} onChange={e=>setLotEditForm(f=>({...f,qteActuelle:e.target.value}))}/></div>
                <div><span style={s.lbl}>Format</span>
                  <div style={{...s.inp,background:"#F0EDE8",color:"#9a8870"}}>{lotEditForm.format} (non modifiable)</div></div>
              </div>
              {editingLot.linkedLotId && stockBouteilles.find(x=>x.id===editingLot.linkedLotId) && (()=>{
                const linked = stockBouteilles.find(x=>x.id===editingLot.linkedLotId);
                return (
                  <div style={{fontSize:"11px",color:"#185FA5",background:"#e8f0fa",border:"0.5px solid #b4d0f0",borderRadius:"4px",padding:"6px 10px"}}>
                    Ce lot est lié au lot "{linked.statut}" ({linked.qteActuelle} btl). Si tu changes la quantité, l'autre lot sera automatiquement ajusté pour garder le total constant.
                  </div>
                );
              })()}
              <div><span style={s.lbl}>Notes</span>
                <input style={s.inp} value={lotEditForm.notes} onChange={e=>setLotEditForm(f=>({...f,notes:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setEditingLot(null);setLotEditForm(null);}}>Annuler</button>
                <button style={s.btn} onClick={saveEditLot}>Enregistrer</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL ACTION LOT == */}
      {lotAction&&(
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"500px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"17px",color:"#2C3E50"}}>
                {lotAction.action==="diviser"?"Diviser le lot":"Mouvement de lot"}
              </div>
              <button style={s.ghost} onClick={()=>{setLotAction(null);setDivPreview(null);}}>x</button>
            </div>
            <div style={{...s.card,marginBottom:"16px",padding:"12px",background:"#F0EDE8"}}>
              <div style={{fontWeight:500,color:"#1a1205"}}>{lotAction.lot.cuvee} {lotAction.lot.millesime}</div>
              <div style={{fontSize:"12px",color:"#9a8870"}}>{lotAction.lot.format} - {lotAction.lot.qteActuelle} btl - {lotAction.lot.lieu} - {lotAction.lot.statut}</div>
            </div>
            {lotAction.action==="mouvement"&&(
              <div style={{display:"grid",gap:"12px"}}>
                <div style={{fontSize:"12px",color:"#185FA5",background:"#e8f0fa",border:"0.5px solid #b4d0f0",borderRadius:"4px",padding:"6px 10px"}}>
                  Le mouvement sert à faire évoluer le lot avant habillage (Sur latte → Dégorgement → Dégorgé) et/ou à changer son lieu de stockage. Pour passer en Habillé CRD/Export, utilise "Diviser".
                </div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                  <div><span style={s.lbl}>Nouveau statut</span>
                    <select style={s.sel} id="mvt_statut" defaultValue={getStatutsMouvement(lotAction.lot.typeProduit).includes(lotAction.lot.statut)?lotAction.lot.statut:getStatutsMouvement(lotAction.lot.typeProduit)[0]}>
                      {getStatutsMouvement(lotAction.lot.typeProduit).map(st=><option key={st} value={st}>{st}</option>)}
                    </select>
                  </div>
                  <div><span style={s.lbl}>Nouveau lieu</span>
                    <select style={s.sel} id="mvt_lieu" defaultValue={lotAction.lot.lieu}>
                      {LIEUX_STOCK.map(l=><option key={l} value={l}>{l}</option>)}
                    </select>
                  </div>
                </div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                  <div><span style={s.lbl}>Quantite concernee</span>
                    <input type="number" style={s.inp} id="mvt_qte" placeholder={"Tout le lot ("+lotAction.lot.qteActuelle+")"}/>
                  </div>
                  <div><span style={s.lbl}>Date</span>
                    <input type="date" style={s.inp} id="mvt_date" defaultValue={new Date().toISOString().slice(0,10)}/>
                  </div>
                </div>
                <div><span style={s.lbl}>Notes</span>
                  <input style={s.inp} id="mvt_notes" placeholder="ex. Degorgement campagne 2026"/>
                </div>
                <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                  <button style={s.ghost} onClick={()=>setLotAction(null)}>Annuler</button>
                  <button style={s.btn} onClick={()=>{
                    const newStatut = document.getElementById("mvt_statut").value;
                    const newLieu = document.getElementById("mvt_lieu").value;
                    const qte = parseInt(document.getElementById("mvt_qte").value)||lotAction.lot.qteActuelle;
                    const date = document.getElementById("mvt_date").value;
                    const notes = document.getElementById("mvt_notes").value;
                    const qteRestante = lotAction.lot.qteActuelle - qte;
                    if(qte <= 0) return alert("Quantite invalide.");
                    if(qte < lotAction.lot.qteActuelle) {
                      const newLotId = "lot_"+Date.now();
                      const newLot = {...lotAction.lot, id:newLotId, qteInitiale:qte, qteActuelle:qte, statut:newStatut, lieu:newLieu, dateMvt:date, notes, linkedLotId:lotAction.lot.id};
                      const updatedLot = {...lotAction.lot, qteActuelle:qteRestante, linkedLotId:newLotId};
                      setStockBouteilles(prev=>[newLot,...prev.map(x=>x.id===lotAction.lot.id?updatedLot:x)]);
                      fbSave("stockBouteilles", newLot.id, newLot);
                      fbSave("stockBouteilles", updatedLot.id, updatedLot);
                    } else {
                      const updatedLot = {...lotAction.lot, statut:newStatut, lieu:newLieu, dateMvt:date, notes};
                      setStockBouteilles(prev=>prev.map(x=>x.id===lotAction.lot.id?updatedLot:x));
                      fbSave("stockBouteilles", updatedLot.id, updatedLot);
                    }
                    setLotAction(null);
                  }}>Enregistrer</button>
                </div>
              </div>
            )}
            {lotAction.action==="diviser"&&!divPreview&&(
              <div style={{display:"grid",gap:"12px"}}>
                <div style={{fontSize:"12px",color:"#185FA5",background:"#e8f0fa",border:"0.5px solid #b4d0f0",borderRadius:"4px",padding:"6px 10px"}}>
                  Diviser sert à passer une partie du lot en habillage, avec déduction automatique des coiffes si le type d'habillage en nécessite. Le lieu reste celui du lot d'origine — utilise "Mouvement" pour le changer.
                </div>
                {lotAction.lot.statut!==getPreHabillageStatut(lotAction.lot.typeProduit)&&(
                  <div style={{fontSize:"12px",color:"#c47800",background:"#fff6e0",border:"0.5px solid #e8c888",borderRadius:"4px",padding:"6px 10px"}}>
                    Ce lot n'est pas au statut "{getPreHabillageStatut(lotAction.lot.typeProduit)}" (statut actuel : {lotAction.lot.statut}). Passe-le d'abord via "Mouvement".
                  </div>
                )}
                <div><span style={s.lbl}>Quantite a separer</span>
                  <input type="number" style={s.inp} id="div_qte" placeholder="ex. 300" max={lotAction.lot.qteActuelle-1}/>
                </div>
                <div><span style={s.lbl}>Statut du nouveau lot</span>
                  <select style={s.sel} id="div_statut" defaultValue={getStatutsHabillage(lotAction.lot.typeProduit,lotAction.lot.format)[0]}>
                    {getStatutsHabillage(lotAction.lot.typeProduit,lotAction.lot.format).map(st=><option key={st} value={st}>{st}</option>)}
                  </select>
                </div>
                <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                  <button style={s.ghost} onClick={()=>setLotAction(null)}>Annuler</button>
                  <button style={s.btn} disabled={lotAction.lot.statut!==getPreHabillageStatut(lotAction.lot.typeProduit)} onClick={()=>{
                    if(lotAction.lot.statut!==getPreHabillageStatut(lotAction.lot.typeProduit)) return alert(`Ce lot doit d'abord etre au statut "${getPreHabillageStatut(lotAction.lot.typeProduit)}" (via Mouvement) avant de pouvoir etre habille.`);
                    const qte = parseInt(document.getElementById("div_qte").value)||0;
                    const statut = document.getElementById("div_statut").value;
                    if(qte<=0||qte>=lotAction.lot.qteActuelle) return alert("Quantite invalide - doit etre entre 1 et "+(lotAction.lot.qteActuelle-1));
                    const typeCoiffe = getTypeCoiffeHabillage(lotAction.lot.typeProduit, statut, lotAction.lot.format);
                    const calcStockPreview = (type) => coiffesStock.filter(c=>c.type===type||(type==="Export"&&c.type==="Export Magnum")).reduce((s,c)=>s+(c.operation==="achat"?parseInt(c.qte)||0:-(parseInt(c.qte)||0)),0);
                    const stockDispo = typeCoiffe ? calcStockPreview(typeCoiffe) : null;
                    setDivPreview({qte, statut, typeCoiffe, stockDispo});
                  }}>Continuer</button>
                </div>
              </div>
            )}

            {lotAction.action==="diviser"&&divPreview&&(()=>{
              const stockApres = divPreview.stockDispo!=null ? divPreview.stockDispo-divPreview.qte : null;
              const stockInsuffisant = stockApres!=null && stockApres<0;
              return (
                <div style={{display:"grid",gap:"12px"}}>
                  <div style={{fontFamily:"Georgia,serif",fontSize:"15px",color:"#2C3E50"}}>Récapitulatif</div>
                  <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",display:"grid",gap:"8px",fontSize:"13px"}}>
                    <div style={{display:"flex",justifyContent:"space-between"}}>
                      <span style={{color:"#7a6840"}}>Fût source</span>
                      <span style={{fontWeight:500,color:"#2C3E50"}}>{lotAction.lot.cuvee} — {lotAction.lot.format}</span>
                    </div>
                    <div style={{display:"flex",justifyContent:"space-between"}}>
                      <span style={{color:"#7a6840"}}>Quantité séparée</span>
                      <span style={{fontWeight:600,color:"#8B7355",fontFamily:"monospace"}}>{divPreview.qte} btl</span>
                    </div>
                    <div style={{display:"flex",justifyContent:"space-between"}}>
                      <span style={{color:"#7a6840"}}>Reste sur le lot d'origine</span>
                      <span style={{fontFamily:"monospace"}}>{lotAction.lot.qteActuelle-divPreview.qte} btl</span>
                    </div>
                    <div style={{display:"flex",justifyContent:"space-between"}}>
                      <span style={{color:"#7a6840"}}>Nouveau statut</span>
                      <span style={{fontWeight:600,color:"#2C3E50"}}>{divPreview.statut}</span>
                    </div>
                    {divPreview.typeCoiffe ? (
                      <div style={{borderTop:"0.5px solid #d4c4a0",paddingTop:"8px",marginTop:"2px"}}>
                        <div style={{display:"flex",justifyContent:"space-between"}}>
                          <span style={{color:"#7a6840"}}>Coiffe déduite</span>
                          <span style={{fontWeight:500,color:"#2C3E50"}}>{divPreview.typeCoiffe} (-{divPreview.qte})</span>
                        </div>
                        <div style={{display:"flex",justifyContent:"space-between"}}>
                          <span style={{color:"#7a6840"}}>Stock coiffes {divPreview.typeCoiffe}</span>
                          <span style={{fontFamily:"monospace",color:stockInsuffisant?"#cc2222":"#2C3E50"}}>{divPreview.stockDispo} → {stockApres}</span>
                        </div>
                      </div>
                    ) : (
                      <div style={{borderTop:"0.5px solid #d4c4a0",paddingTop:"8px",marginTop:"2px",color:"#9a8870",fontStyle:"italic"}}>Habillage neutre — aucune coiffe à déduire.</div>
                    )}
                  </div>
                  {stockInsuffisant && (
                    <div style={{fontSize:"12px",color:"#cc2222",background:"#fde8e8",border:"0.5px solid #f0b4b4",borderRadius:"4px",padding:"6px 10px"}}>
                      Attention : le stock de coiffes {divPreview.typeCoiffe} passerait en négatif ({stockApres}). Vérifie ton stock avant de confirmer.
                    </div>
                  )}
                  <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                    <button style={s.ghost} onClick={()=>setDivPreview(null)}>Modifier</button>
                    <button style={s.btn} onClick={()=>{
                      const {qte, statut, typeCoiffe} = divPreview;
                      const lieu = lotAction.lot.lieu;
                      let divisionCoiffeId = null;
                      if(typeCoiffe) {
                        const deduction = {id:"coiffe_"+Date.now(),type:typeCoiffe,operation:"utilisation",qte:String(qte),date:new Date().toISOString().slice(0,10),notes:"Division - Habillage "+lotAction.lot.cuvee,timestamp:new Date().toISOString()};
                        divisionCoiffeId = deduction.id;
                        setCoiffesStock(prev=>[deduction,...prev]);
                        fbSave("coiffes",deduction.id,deduction);
                      }
                      const newLotId = "lot_"+Date.now();
                      const newLot = {...lotAction.lot, id:newLotId, qteInitiale:qte, qteActuelle:qte, statut, lieu, linkedLotId:lotAction.lot.id, divisionCoiffeId};
                      const updatedLot = {...lotAction.lot, qteActuelle:lotAction.lot.qteActuelle-qte, linkedLotId:newLotId};
                      setStockBouteilles(prev=>[newLot,...prev.map(x=>x.id===lotAction.lot.id?updatedLot:x)]);
                      fbSave("stockBouteilles", newLot.id, newLot);
                      fbSave("stockBouteilles", updatedLot.id, updatedLot);
                      setLotAction(null); setDivPreview(null);
                    }}>Confirmer la division</button>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* == MODAL CLOTURE MENSUELLE == */}
      {showCloture && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"660px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"20px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>Cloture mensuelle</div>
              <button style={s.ghost} onClick={()=>setShowCloture(false)}>x</button>
            </div>
            <div style={{display:"grid",gap:"14px"}}>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"12px"}}>
                <div><span style={s.lbl}>Mois *</span>
                  <input type="month" style={s.inp} value={clotureForm.date} onChange={e=>setClotureForm(f=>({...f,date:e.target.value}))}/></div>
                <div><span style={s.lbl}>Operateur *</span>
                  <select style={s.sel} value={clotureForm.operateur} onChange={e=>setClotureForm(f=>({...f,operateur:e.target.value}))}>
                    <option value="">Selectionner...</option>
                    {degustateurs.map(d=><option key={d.nom} value={d.nom}>{d.nom}</option>)}
                  </select></div>
              </div>

              {/* Saisie manuelle */}
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"10px"}}>
                  <span style={s.lbl}>Ventes par reference</span>
                  <button style={s.btnSm} onClick={()=>setClotureForm(f=>({...f,lignes:[...f.lignes,{cuvee:"",millesime:"",format:"75",lieu:"Epernay",qte:0}]}))}>+ Ligne</button>
                </div>
                {clotureForm.lignes.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucune ligne. Ajoutez ou importez.</div>}
                {clotureForm.lignes.map((l,i)=>(
                  <div key={i} style={{display:"grid",gridTemplateColumns:"1fr 80px 80px 1fr 60px 30px",gap:"6px",marginBottom:"6px",alignItems:"center"}}>
                    <input style={{...s.inp,padding:"5px 8px",fontSize:"12px"}} placeholder="Cuvee" value={l.cuvee} onChange={e=>{const ls=[...clotureForm.lignes];ls[i]={...ls[i],cuvee:e.target.value};setClotureForm(f=>({...f,lignes:ls}));}}/>
                    <input style={{...s.inp,padding:"5px 8px",fontSize:"12px"}} placeholder="Mill." value={l.millesime} onChange={e=>{const ls=[...clotureForm.lignes];ls[i]={...ls[i],millesime:e.target.value};setClotureForm(f=>({...f,lignes:ls}));}}/>
                    <select style={{...s.sel,padding:"5px 8px",fontSize:"12px"}} value={l.format} onChange={e=>{const ls=[...clotureForm.lignes];ls[i]={...ls[i],format:e.target.value};setClotureForm(f=>({...f,lignes:ls}));}}>
                      <option value="75">75cl</option><option value="magnum">Magnum</option><option value="jeroboam">Jeroboam</option>
                    </select>
                    <select style={{...s.sel,padding:"5px 8px",fontSize:"12px"}} value={l.lieu} onChange={e=>{const ls=[...clotureForm.lignes];ls[i]={...ls[i],lieu:e.target.value};setClotureForm(f=>({...f,lignes:ls}));}}>
                      {LIEUX_STOCK.map(loc=><option key={loc} value={loc}>{loc}</option>)}
                    </select>
                    <input type="number" style={{...s.inp,padding:"5px 8px",fontSize:"12px"}} placeholder="Qte" value={l.qte} onChange={e=>{const ls=[...clotureForm.lignes];ls[i]={...ls[i],qte:parseInt(e.target.value)||0};setClotureForm(f=>({...f,lignes:ls}));}}/>
                    <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4",padding:"4px 6px"}} onClick={()=>setClotureForm(f=>({...f,lignes:f.lignes.filter((_,j)=>j!==i)}))}>x</button>
                  </div>
                ))}
              </div>

              {/* Import CSV */}
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"8px"}}>Import CSV (format: cuvee;millesime;format;lieu;qte)</div>
                <textarea style={{...s.inp,height:"80px",resize:"vertical",fontSize:"12px"}} placeholder="cuvee;millesime;format;lieu;qte" value={clotureForm.importCsv} onChange={e=>setClotureForm(f=>({...f,importCsv:e.target.value}))}/>
                <button style={{...s.ghostSm,marginTop:"6px"}} onClick={importCsvCloture}>Importer les lignes</button>
              </div>

              <div><span style={s.lbl}>Notes</span>
                <textarea style={{...s.inp,height:"58px",resize:"vertical"}} value={clotureForm.notes} onChange={e=>setClotureForm(f=>({...f,notes:e.target.value}))}/></div>

              {clotureForm.lignes.length>0&&(
                <div style={{background:"#d0f0dc",borderRadius:"6px",padding:"10px 14px",fontSize:"12px",color:"#1a7a40"}}>
                  <strong>{clotureForm.lignes.reduce((s,l)=>s+(parseInt(l.qte)||0),0)} bouteilles</strong> seront deduites du stock.
                </div>
              )}

              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>setShowCloture(false)}>Annuler</button>
                <button style={s.btn} onClick={submitCloture}>Valider la cloture</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* == MODAL TIRAGE == */}
      {showTirageForm && (
        <div style={s.modal}>
          <div style={{...s.modalBox,width:"700px"}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"22px"}}>
              <div style={{fontFamily:"Georgia,serif",fontSize:"18px",color:"#2C3E50"}}>{editingTirage ? `Modifier tirage - ${editingTirage.cuvee}` : "Nouveau tirage"}</div>
              <button style={s.ghost} onClick={()=>{setShowTirageForm(false);setEditingTirage(null);setTirageForm(TIRAGE_EMPTY);}}>x</button>
            </div>
            <div style={{display:"grid",gap:"16px"}}>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"10px",fontSize:"11px"}}>Identification du tirage</div>
                <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(150px,1fr))",gap:"12px"}}>
                  <div><span style={s.lbl}>Type de produit *</span>
                    <select style={s.sel} value={tirageForm.typeProduit||"champagne"} onChange={e=>setTirageForm(f=>({...f,typeProduit:e.target.value}))}>
                      <option value="champagne">Champagne</option>
                      <option value="coteaux_blanc">Coteaux Champenois Blanc</option>
                      <option value="coteaux_rouge">Coteaux Champenois Rouge</option>
                      <option value="ratafia">Ratafia</option>
                    </select></div>
                  <div style={{display:"flex",alignItems:"center",gap:"8px",paddingTop:"18px"}}>
                    <input type="checkbox" id="tirageIsBio" checked={bioEffectifTirage(tirageForm)} onChange={e=>setTirageForm(f=>({...f,isBio:e.target.checked,isBioManuel:true}))} style={{width:"16px",height:"16px",cursor:"pointer"}}/>
                    <label htmlFor="tirageIsBio" style={{fontSize:"12px",color:"#2d6a00",fontWeight:500,cursor:"pointer"}}>🌿 Certification BIO</label>
                  </div>
                  <div><span style={s.lbl}>Date *</span>
                    <input type="date" style={s.inp} value={tirageForm.date} onChange={e=>setTirageForm(f=>({...f,date:e.target.value}))}/></div>
                  <div><span style={s.lbl}>Operateur *</span>
                    <select style={s.sel} value={tirageForm.operateur} onChange={e=>setTirageForm(f=>({...f,operateur:e.target.value}))}>
                      <option value="">Selectionner...</option>
                      {degustateurs.map(d=><option key={d.nom} value={d.nom}>{d.nom}</option>)}
                    </select></div>
                  <div><span style={s.lbl}>Millesime</span>
                    <input type="number" style={s.inp} placeholder="ex. 2025" value={tirageForm.millesime} onChange={e=>setTirageForm(f=>({...f,millesime:e.target.value}))}/></div>
                </div>
                <div style={{marginTop:"10px"}}>
                  <span style={s.lbl}>Cuvee / Denomination *</span>
                  <input style={s.inp} placeholder="ex. FONTINETTE..." value={tirageForm.cuvee} onChange={e=>setTirageForm(f=>({...f,cuvee:e.target.value}))}/></div>
              </div>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"10px",fontSize:"11px"}}>Assemblage - Volume vin (depuis la cuverie)</div>
                {editingTirage&&<div style={{fontSize:"11px",color:"#c47800",background:"#E8E0D0",border:"0.5px solid #e8c888",borderRadius:"4px",padding:"6px 10px",marginBottom:"10px"}}>En mode modification, le volume de la cuve source n'est pas recalcule automatiquement.</div>}
                <div style={{display:"grid",gridTemplateColumns:"1fr 140px",gap:"12px"}}>
                  <div>
                    <span style={s.lbl}>Cuve source (cuverie)</span>
                    <select style={s.sel} value={tirageForm.cuveSourceId} onChange={e=>setTirageForm(f=>({...f,cuveSourceId:e.target.value}))}>
                      <option value="">-- Aucune --</option>
                      {cuvesCuverie.filter(c=>c.type!=="bourbes"&&(parseFloat(c.contenuActuelHL)||0)>0).map(c=>(
                        <option key={c.id} value={c.id}>{c.nom}{c.notes?" — "+c.notes:""} (dispo: {((parseFloat(c.contenuActuelHL)||0)*100).toLocaleString()} L)</option>
                      ))}
                    </select>
                    {tirageForm.cuveSourceId && cuvesCuverie.find(c=>c.id===tirageForm.cuveSourceId)?.notes && (
                      <div style={{fontSize:"11px",color:"#533AB7",marginTop:"4px",fontStyle:"italic"}}>
                        Contenu : {cuvesCuverie.find(c=>c.id===tirageForm.cuveSourceId).notes}
                      </div>
                    )}
                  </div>
                  <div>
                    <span style={s.lbl}>Volume vin (L)</span>
                    <input type="number" style={{...s.inp,fontSize:"18px",fontWeight:500,color:"#533AB7",textAlign:"center",padding:"12px"}} placeholder="0"
                      value={tirageForm.volumeTotal} onChange={e=>setTirageForm(f=>({...f,volumeTotal:e.target.value}))}/></div>
                </div>
              </div>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:"10px",gap:"8px",flexWrap:"wrap"}}>
                  <div style={{...s.lbl,fontSize:"11px",marginBottom:0}}>Produits œnologiques ajoutés</div>
                  <span style={{fontSize:"10px",color:"#9a8870",fontStyle:"italic"}}>n'ajoute rien au volume tiré</span>
                </div>
                {(()=>{
                  const prods = tirageForm.produitsOeno||[];
                  const nomsConnus = [...new Set(tirages.flatMap(t=>(t.produitsOeno||[]).map(p=>p.nom)).filter(Boolean))].sort();
                  const majProd = (i,champ,val) => setTirageForm(f=>({...f,produitsOeno:(f.produitsOeno||[]).map((p,j)=>j===i?{...p,[champ]:val}:p)}));
                  return (
                    <div style={{display:"grid",gap:"8px"}}>
                      {prods.length===0&&<div style={{fontSize:"12px",color:"#9a8870",fontStyle:"italic"}}>Aucun produit ajouté.</div>}
                      {prods.map((p,i)=>(
                        <div key={i} style={{display:"grid",gridTemplateColumns:"2fr 1.3fr 1fr 0.9fr auto",gap:"8px",alignItems:"end"}}>
                          <div>{i===0&&<span style={s.lbl}>Produit</span>}
                            <input style={s.inp} list="produits-oeno-tirage" placeholder="ex. Liqueur de tirage, levures EC1118, adjuvant…" value={p.nom} onChange={e=>majProd(i,"nom",e.target.value)}/></div>
                          <div>{i===0&&<span style={s.lbl}>N° de lot</span>}
                            <input style={s.inp} placeholder="ex. LOT-2025-042" value={p.lot} onChange={e=>majProd(i,"lot",e.target.value)}/></div>
                          <div>{i===0&&<span style={s.lbl}>Quantité</span>}
                            <input type="number" style={s.inp} placeholder="0" value={p.quantite} onChange={e=>majProd(i,"quantite",e.target.value)}/></div>
                          <div>{i===0&&<span style={s.lbl}>Unité</span>}
                            <select style={s.sel} value={p.unite||"g"} onChange={e=>majProd(i,"unite",e.target.value)}>
                              {["g","kg","g/hL","mL","cL","L","mL/hL"].map(u=><option key={u} value={u}>{u}</option>)}
                            </select></div>
                          <button style={{...s.ghostSm,color:"#cc2222",borderColor:"#f0b4b4",height:"36px"}} title="Retirer ce produit"
                            onClick={()=>setTirageForm(f=>({...f,produitsOeno:(f.produitsOeno||[]).filter((_,j)=>j!==i)}))}>✕</button>
                        </div>
                      ))}
                      <datalist id="produits-oeno-tirage">{nomsConnus.map(n=><option key={n} value={n}/>)}</datalist>
                      <div>
                        <button style={s.ghostSm} onClick={()=>setTirageForm(f=>({...f,produitsOeno:[...(f.produitsOeno||[]),{nom:"",lot:"",quantite:"",unite:"g"}]}))}>+ Ajouter un produit</button>
                      </div>
                    </div>
                  );
                })()}
                {calcVolLevain(tirageForm)>0&&(
                  <div style={{fontSize:"11px",color:"#7a5200",marginTop:"10px",background:"#fbe8c8",borderRadius:"5px",padding:"6px 10px"}}>
                    Ancien tirage : un levain de {calcVolLevain(tirageForm).toFixed(1)} L ({tirageForm.levainLevureNom||"levure"}) avait été saisi et reste compté dans le volume assemblé.
                  </div>
                )}
              </div>
              <div style={{background:"#f5e8cc",borderRadius:"8px",padding:"14px",border:"0.5px solid #e0c050"}}>
                <div style={{...s.lbl,marginBottom:"8px",fontSize:"11px",color:"#2C3E50"}}>Volume total assemble</div>
                <div style={{display:"flex",alignItems:"baseline",gap:"8px"}}>
                  <div style={{fontSize:"28px",fontWeight:500,color:"#2C3E50"}}>{calcTotalAssemble(tirageForm).toFixed(1)} L</div>
                  <div style={{fontSize:"12px",color:"#9a8870"}}>= {tirageForm.volumeTotal||0} L vin{calcVolLevain(tirageForm)>0?` + ${calcVolLevain(tirageForm).toFixed(1)} L levain (ancien)`:""}</div>
                </div>
              </div>
              <div style={{background:"#F0EDE8",borderRadius:"8px",padding:"14px",border:"0.5px solid #d4c4a0"}}>
                <div style={{...s.lbl,marginBottom:"10px",fontSize:"11px"}}>Mise en bouteilles - 1 numero de lot par format</div>
                <div style={{display:"grid",gap:"10px"}}>
                  {[[tirageForm.typeProduit==="ratafia"?"Bouteilles 50cl":"Bouteilles 75cl","qte75","lot75","#2d6a00",tirageForm.typeProduit==="ratafia"?0.5:0.75],["Magnums 1.5L","qteMagnum","lotMagnum","#8b5e0a",1.5],["Jeroboams 3L","qteJeroboam","lotJeroboam","#8B0000",3.0]].map(([lbl,qk,lk,col,vol])=>(
                    <div key={lbl} style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:"10px",padding:"10px",background:"#fffdf7",borderRadius:"6px",border:"0.5px solid #e2d9c5"}}>
                      <div>
                        <span style={s.lbl}>{lbl}</span>
                        <input type="number" style={s.inp} placeholder="0" value={tirageForm[qk]} onChange={e=>setTirageForm(f=>({...f,[qk]:e.target.value}))}/>
                        {tirageForm[qk]&&<div style={{fontSize:"11px",color:col,marginTop:"3px",fontFamily:"monospace"}}>{((parseFloat(tirageForm[qk])||0)*vol).toFixed(1)} L</div>}
                      </div>
                      <div>
                        <span style={s.lbl}>N° de lot <span style={{color:"#cc2222"}}>*</span></span>
                        <input style={{...s.inp,borderColor:tirageForm[qk]&&!tirageForm[lk]?"#e8a0a0":undefined}}
                          placeholder={`ex. LOT-${new Date().getFullYear()}-001`}
                          value={tirageForm[lk]} onChange={e=>setTirageForm(f=>({...f,[lk]:e.target.value}))}/>
                      </div>
                    </div>
                  ))}
                </div>
                {(tirageForm.qte75||tirageForm.qteMagnum||tirageForm.qteJeroboam)&&(
                  <div style={{marginTop:"12px",padding:"10px",background:"#d0f0dc",borderRadius:"6px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <span style={{fontSize:"12px",color:"#1a7a40"}}>Total mis en bouteilles</span>
                    <span style={{fontSize:"18px",fontWeight:500,color:"#1a7a40"}}>{calcVolBouteilles(tirageForm).toFixed(1)} L</span>
                  </div>
                )}
              </div>
              <div><span style={s.lbl}>Notes / Observations</span>
                <textarea style={{...s.inp,height:"64px",resize:"vertical"}} placeholder="Conditions, observations..." value={tirageForm.notes} onChange={e=>setTirageForm(f=>({...f,notes:e.target.value}))}/></div>
              <div style={{display:"flex",gap:"8px",justifyContent:"flex-end",borderTop:"0.5px solid #d4c4a0",paddingTop:"14px"}}>
                <button style={s.ghost} onClick={()=>{setShowTirageForm(false);setEditingTirage(null);setTirageForm(TIRAGE_EMPTY);}}>Annuler</button>
                <button style={s.btn} onClick={submitTirage}>{editingTirage?"Sauvegarder":"Enregistrer le tirage"}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showReset && (
        <div style={{position:"fixed",inset:0,background:"rgba(30,20,5,0.78)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:2000}}>
          <div style={{background:"#fffdf7",border:"1px solid #e8a0a0",borderRadius:"10px",padding:"32px",width:"440px"}}>
            <div style={{fontFamily:"'Playfair Display',serif",fontSize:"18px",color:"#cc2222",marginBottom:"12px"}}>
              <i className="ti ti-alert-triangle" style={{marginRight:"8px"}}/>Réinitialiser les données
            </div>
            <p style={{fontSize:"13px",color:"#5a4a30",lineHeight:"1.7",marginBottom:"8px"}}>
              Cette action va <strong style={{color:"#1a1205"}}>effacer toutes les données sauvegardées</strong> dans ce navigateur et recharger les <strong style={{color:"#1a1205"}}>90 fûts</strong> avec les 4 appellations.
            </p>
            <p style={{fontSize:"12px",color:"#7a6840",lineHeight:"1.6",marginBottom:"24px"}}>
              Mouvements, notes de dégustation et préférences de dégustateurs seront perdus. À utiliser si les données affichées semblent incorrectes ou vides.
            </p>
            <div style={{display:"flex",gap:"10px",justifyContent:"flex-end"}}>
              <button style={{background:"none",color:"#6a5838",border:"1px solid #cfc0a0",borderRadius:"4px",padding:"8px 16px",fontSize:"12px",cursor:"pointer",fontFamily:"inherit"}}
                onClick={()=>setShowReset(false)}>
                Annuler
              </button>
              <button style={{background:"#cc2222",color:"#fff",border:"none",borderRadius:"4px",padding:"8px 16px",fontSize:"12px",fontWeight:700,cursor:"pointer",fontFamily:"inherit",letterSpacing:"0.05em"}}
                onClick={async ()=>{
                  // Save initial data to Firebase
                  const batch = writeBatch(db);
                  INIT_TONNEAUX.forEach(t=>batch.set(doc(db,"tonneaux",t.id),{...t,_ts:new Date().toISOString()}));
                  INIT_DEGUSTATIONS.forEach(d=>batch.set(doc(db,"degustations",d.id),{...d,_ts:new Date().toISOString()}));
                  await batch.commit();
                  setMouvements([]); setCampagnes([]); setTirages([]); setVendanges([]); setParcelles([]);
                  setShowReset(false); setView("dashboard");
                }}>
                <i className="ti ti-trash" style={{marginRight:"6px"}}/>Réinitialiser
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
