const http = require('http');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const { Afip } = require('@afipsdk/afip.js');

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.AFIP_GATEWAY_TOKEN || '';
const CUIT = Number(process.env.AFIP_CUIT || '30718991850');
const PTO_VTA = Number(process.env.AFIP_PTO_VTA || '5');
const IS_PROD = (process.env.AFIP_ENV || 'prod').toLowerCase() === 'prod';

function readPem(envKey, fallbackPath){
  if (process.env[envKey]) return process.env[envKey];
  try { return fs.readFileSync(fallbackPath); } catch { return null; }
}

const certPath = process.env.AFIP_CERT_PATH || path.join(__dirname, 'afip_cert.crt');
const keyPath = process.env.AFIP_KEY_PATH || path.join(__dirname, 'afip_private_key.pem');
const cert = readPem('AFIP_CERT', certPath);
const key = readPem('AFIP_KEY', keyPath);

if (!cert || !key) {
  console.error('Missing AFIP cert or key. Set AFIP_CERT/AFIP_KEY env vars or provide files in afip-config/.');
  process.exit(1);
}

const afip = new Afip({ CUIT, cert, key, production: IS_PROD });

function json(res, status, body){
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*'
  });
  res.end(JSON.stringify(body));
}

function notFound(res){ json(res, 404, { success:false, error:'not found' }); }

function authOk(req){
  if (!TOKEN) return true;
  const h = req.headers['authorization'];
  if (!h) return false;
  const [t,v] = h.split(' ');
  return t === 'Bearer' && v === TOKEN;
}

async function parseBody(req){
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function todayAfip(){
  const d = new Date();
  return Number(`${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`);
}

async function handleEmit(body){
  const monto = Number(body.monto || 0);
  const concepto = body.concepto || 'Servicios Logisticos';
  if (!monto || !isFinite(monto)) return { status:400, body:{ success:false, error:'Monto invalido' } };

  const docRaw = (body.cliente?.cuit || '').toString().replace(/\D/g,'');
  const docTipo = docRaw ? 80 : 99; // CUIT/CUIL else Consumidor Final
  const docNro = docRaw ? Number(docRaw) : 0;
  const cbteTipo = Number(body.tipoCbte || 1); // 1 = Factura A
  const neto = +(monto / 1.21).toFixed(2);
  const iva = +(monto - neto).toFixed(2);

  const last = await afip.ElectronicBilling.getLastVoucher(PTO_VTA, cbteTipo);
  const next = Number(last || 0) + 1;

  const payload = {
    CantReg: 1,
    PtoVta: PTO_VTA,
    CbteTipo: cbteTipo,
    Concepto: 2,
    DocTipo: docTipo,
    DocNro: docNro,
    CbteDesde: next,
    CbteHasta: next,
    CbteFch: todayAfip(),
    ImpTotal: monto,
    ImpTotConc: 0,
    ImpNeto: neto,
    ImpOpEx: 0,
    ImpIVA: iva,
    ImpTrib: 0,
    MonId: 'PES',
    MonCotiz: 1,
    Iva: [{ Id: 5, BaseImp: neto, Importe: iva }]
  };

  const resp = await afip.ElectronicBilling.createVoucher(payload);
  return { status:200, body:{ success:true, cae: resp?.CAE || '', caeVto: resp?.CAEFchVto || '', cbteNro: next, concepto, monto } };
}

async function handleLast(query){
  const cbteTipo = Number(query?.get ? query.get('tipoCbte') : (query?.tipoCbte || 1) );
  const last = await afip.ElectronicBilling.getLastVoucher(PTO_VTA, cbteTipo);
  return { status:200, body:{ success:true, cbteTipo, puntoVenta: PTO_VTA, last } };
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host||'localhost'}`);

    if (req.method === 'OPTIONS') {
      return json(res, 204, { ok:true });
    }

    if (!authOk(req)) return json(res, 401, { success:false, error:'unauthorized' });

    if (req.method === 'POST' && urlObj.pathname === '/wsfe/emit') {
      const body = await parseBody(req);
      const out = await handleEmit(body);
      return json(res, out.status, out.body);
    }

    if (req.method === 'GET' && urlObj.pathname === '/wsfe/last') {
      const out = await handleLast(urlObj.searchParams);
      return json(res, out.status, out.body);
    }

    return notFound(res);
  } catch (e) {
    console.error('gateway error', e);
    return json(res, 500, { success:false, error: e?.message || String(e) });
  }
});

server.listen(PORT, () => {
  console.log(`AFIP gateway listening on port ${PORT} (pv ${PTO_VTA}, env ${IS_PROD ? 'prod' : 'homo'})`);
});
