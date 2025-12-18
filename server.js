const http = require('http');
const { URL } = require('url');
const fs = require('fs');
const path = require('path');
const soap = require('soap');
const { DOMParser } = require('@xmldom/xmldom');
const crypto = require('crypto');
const moment = require('moment');

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.AFIP_GATEWAY_TOKEN || '';
const CUIT = Number(process.env.AFIP_CUIT || '30718991850');
const PTO_VTA = Number(process.env.AFIP_PTO_VTA || '5');
const IS_PROD = (process.env.AFIP_ENV || 'prod').toLowerCase() === 'prod';

// URLs de AFIP
const WSAA_URL = IS_PROD 
  ? 'https://wsaa.afip.gov.ar/ws/services/LoginCms?wsdl' 
  : 'https://wsaahomo.afip.gov.ar/ws/services/LoginCms?wsdl';

const WSFE_URL = IS_PROD 
  ? 'https://servicios1.afip.gov.ar/wsfev1/service.asmx?WSDL' 
  : 'https://wswhomo.afip.gov.ar/wsfev1/service.asmx?WSDL';

// Certificados
const certPath = process.env.AFIP_CERT_PATH || path.join(__dirname, 'afip_cert.crt');
const keyPath = process.env.AFIP_KEY_PATH || path.join(__dirname, 'afip_private_key.pem');
const cert = fs.readFileSync(certPath, 'utf8');
const key = fs.readFileSync(keyPath, 'utf8');

// Cache de Token y Sign
let authCache = { token: null, sign: null, expiration: null };

function json(res, status, body){
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*'
  });
  res.end(JSON.stringify(body));
}

function authOk(req){
  if (!TOKEN) return true;
  const h = req.headers['authorization'];
  if (!h) return false;
  const [t,v] = h.split(' ');
  return t === 'Bearer' && v === TOKEN;
}

// Generar Login Ticket Request (CMS)
function createLoginTicketRequest() {
  const date = new Date();
  const genTime = new Date(date.getTime() - 600000).toISOString(); // -10 min
  const expTime = new Date(date.getTime() + 600000).toISOString(); // +10 min
  
  return `<?xml version="1.0" encoding="UTF-8"?>
    <loginTicketRequest version="1.0">
      <header>
        <uniqueId>${Math.floor(date.getTime() / 1000)}</uniqueId>
        <generationTime>${genTime}</generationTime>
        <expirationTime>${expTime}</expirationTime>
      </header>
      <service>wsfe</service>
    </loginTicketRequest>`;
}

// Firmar CMS (PKCS#7) usando OpenSSL (via child_process)
const { execSync } = require('child_process');
const tmp = require('os').tmpdir();

function signCMS(xml) {
  const id = Date.now();
  const xmlPath = path.join(tmp, `tra_${id}.xml`);
  const cmsPath = path.join(tmp, `tra_${id}.cms`);
  
  fs.writeFileSync(xmlPath, xml);
  
  // Comando OpenSSL para firmar
  try {
    execSync(`openssl smime -sign -in "${xmlPath}" -out "${cmsPath}" -signer "${certPath}" -inkey "${keyPath}" -outform PEM -nodetach`, { stdio: 'pipe' });
    
    // Leer el resultado. OpenSSL PEM output incluye headers, necesitamos el base64 del body.
    const pem = fs.readFileSync(cmsPath, 'utf8');
    // Extraer solo el base64 entre -----BEGIN CMS----- y -----END CMS-----
    const lines = pem.split('\n').filter(l => !l.includes('-----') && l.trim().length > 0);
    return lines.join('');
  } catch (e) {
    console.error('OpenSSL error:', e.message);
    throw new Error('Error firmando certificado con OpenSSL');
  } finally {
    try { fs.unlinkSync(xmlPath); fs.unlinkSync(cmsPath); } catch {}
  }
}

async function getAuth() {
  if (authCache.token && authCache.expiration && new Date() < authCache.expiration) {
    return { Token: authCache.token, Sign: authCache.sign, Cuit: CUIT };
  }

  console.log('Generando nuevo Token AFIP...');
  const tra = createLoginTicketRequest();
  const cms = signCMS(tra);

  const client = await soap.createClientAsync(WSAA_URL);
  const [result] = await client.loginCmsAsync({ in0: cms });
  
  const loginTicketResponse = result.loginCmsReturn;
  const parser = new DOMParser();
  const doc = parser.parseFromString(loginTicketResponse, 'text/xml');
  
  const token = doc.getElementsByTagName('token')[0].textContent;
  const sign = doc.getElementsByTagName('sign')[0].textContent;
  const exp = doc.getElementsByTagName('expirationTime')[0].textContent;

  authCache = { token, sign, expiration: new Date(exp) };
  return { Token: token, Sign: sign, Cuit: CUIT };
}

async function getWSFE() {
  return await soap.createClientAsync(WSFE_URL);
}

async function handleLast(query) {
  const auth = await getAuth();
  const client = await getWSFE();
  const cbteTipo = Number(query?.get ? query.get('tipoCbte') : (query?.tipoCbte || 1));
  
  const [result] = await client.FECompUltimoAutorizadoAsync({
    Auth: auth,
    PtoVta: PTO_VTA,
    CbteTipo: cbteTipo
  });

  if (result.FECompUltimoAutorizadoResult.Errors) {
    throw new Error(JSON.stringify(result.FECompUltimoAutorizadoResult.Errors));
  }

  return { 
    status: 200, 
    body: { 
      success: true, 
      last: result.FECompUltimoAutorizadoResult.CbteNro,
      ptoVta: PTO_VTA,
      cbteTipo 
    } 
  };
}

async function handleEmit(body) {
  const auth = await getAuth();
  const client = await getWSFE();
  
  const monto = Number(body.monto || 0);
  const concepto = body.concepto || 'Servicios Logisticos';
  const docRaw = (body.cliente?.cuit || '').toString().replace(/\D/g,'');
  const docTipo = docRaw ? 80 : 99; 
  const docNro = docRaw ? Number(docRaw) : 0;
  const cbteTipo = Number(body.tipoCbte || 1);
  
  const neto = +(monto / 1.21).toFixed(2);
  const iva = +(monto - neto).toFixed(2);

  // Obtener ultimo
  const [lastRes] = await client.FECompUltimoAutorizadoAsync({
    Auth: auth,
    PtoVta: PTO_VTA,
    CbteTipo: cbteTipo
  });
  const next = Number(lastRes.FECompUltimoAutorizadoResult.CbteNro || 0) + 1;
  const fecha = moment().format('YYYYMMDD');

  const req = {
    Auth: auth,
    FeCAEReq: {
      FeCabReq: {
        CantReg: 1,
        PtoVta: PTO_VTA,
        CbteTipo: cbteTipo
      },
      FeDetReq: {
        FECAEDetRequest: {
          Concepto: 2, // Servicios
          DocTipo: docTipo,
          DocNro: docNro,
          CbteDesde: next,
          CbteHasta: next,
          CbteFch: fecha,
          ImpTotal: monto,
          ImpTotConc: 0,
          ImpNeto: neto,
          ImpOpEx: 0,
          ImpIVA: iva,
          ImpTrib: 0,
          MonId: 'PES',
          MonCotiz: 1,
          Iva: {
            AlicIva: [
              { Id: 5, BaseImp: neto, Importe: iva } // 21%
            ]
          }
        }
      }
    }
  };

  // Agregar periodo si es servicio
  if (req.FeCAEReq.FeDetReq.FECAEDetRequest.Concepto !== 1) {
    req.FeCAEReq.FeDetReq.FECAEDetRequest.FchServDesde = fecha;
    req.FeCAEReq.FeDetReq.FECAEDetRequest.FchServHasta = fecha;
    req.FeCAEReq.FeDetReq.FECAEDetRequest.FchVtoPago = fecha;
  }

  const [caeRes] = await client.FECAESolicitarAsync(req);
  
  if (caeRes.FECAESolicitarResult.Errors) {
    throw new Error(JSON.stringify(caeRes.FECAESolicitarResult.Errors));
  }

  const det = caeRes.FECAESolicitarResult.FeDetResp.FECAEDetResponse[0] || caeRes.FECAESolicitarResult.FeDetResp.FECAEDetResponse;
  
  if (det.Resultado === 'R') {
    throw new Error(JSON.stringify(det.Observaciones));
  }

  return {
    status: 200,
    body: {
      success: true,
      cae: det.CAE,
      caeVto: det.CAEFchVto,
      cbteNro: next,
      concepto,
      monto
    }
  };
}

async function parseBody(req){
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(data)); } catch (e) { resolve({}); }
    });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, `http://${req.headers.host||'localhost'}`);
    if (req.method === 'OPTIONS') return json(res, 204, { ok:true });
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

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return json(res, 500, { success:false, error: e.message });
  }
});

server.listen(PORT, () => console.log(`Gateway SOAP listening on ${PORT}`));
