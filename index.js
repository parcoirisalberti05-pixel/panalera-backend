const express = require('express');
const cors = require('cors');
require('dotenv').config();
const crypto = require('crypto');
const pool = require('./db');
const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);
const { MercadoPagoConfig, Preference } = require('mercadopago');

const mercadopago = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN_TEST
});

async function enviarEmailConfirmacion(pedido) {
  try {
    let itemsHtml = '';
    const items = typeof pedido.items === 'string' ? JSON.parse(pedido.items) : pedido.items;
    items.forEach(it => {
      const nombre = it.nombre || it.name || 'Producto';
      const cantidad = it.cantidad || it.quantity || 1;
      itemsHtml += `<li>${cantidad} x ${nombre}</li>`;
    });

      await resend.emails.send({  
      from: 'Pañalera Arcoiris <pedidos@parcoiris.com.ar>',
      to: pedido.cliente_email,
      subject: `Confirmación de tu pedido - ${pedido.numero_seguimiento}`,
      html: `
        <h2>¡Gracias por tu compra, ${pedido.cliente_nombre}!</h2>
        <p>Tu pedido fue registrado con éxito.</p>
        <p><strong>Número de seguimiento:</strong> ${pedido.numero_seguimiento}</p>
        <p><strong>Productos:</strong></p>
        <ul>${itemsHtml}</ul>
        <p><strong>Total:</strong> $${Number(pedido.total).toLocaleString('es-AR')}</p>
        <p><strong>Dirección de entrega:</strong> ${pedido.direccion}${pedido.localidad ? ', ' + pedido.localidad : ''}</p>
        <p>Guardá este número para hacer seguimiento de tu pedido en nuestro sitio.</p>
        <p>¡Gracias por elegirnos!</p>
      `
    });
    console.log('Email de confirmación enviado a', pedido.cliente_email);
  } catch (error) {
    console.error('Error al enviar email:', error.message);
  }
}

const app = express();
app.use(express.static(__dirname));
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// Protege las rutas de administración con la clave PEDIDOS_ADMIN_KEY (header x-admin-key).
// Si la variable no está configurada en el servidor, rechaza todo (nunca deja pasar).
function requireAdmin(req, res, next) {
  const esperada = process.env.PEDIDOS_ADMIN_KEY;
  const recibida = req.headers['x-admin-key'];
  if (!esperada || !recibida) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  const a = Buffer.from(String(recibida));
  const b = Buffer.from(String(esperada));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'No autorizado' });
  }
  next();
}

app.get('/', (req, res) => {
  res.send('Backend de Pañalera Arcoiris funcionando');
});

// Trae productos con su stock actual calculado
app.get('/api/productos', async (req, res) => {
  try {
    const { buscar } = req.query;
    let query = `
      SELECT p.*, 
        COALESCE(SUM(
          CASE WHEN m.tipo = 'venta' THEN -m.cantidad ELSE m.cantidad END
        ), 0) AS stock
      FROM productos p
      LEFT JOIN movimientos_stock m ON m.producto_id = p.id
    `;
    const params = [];

    if (buscar) {
      query += ` WHERE p.nombre ILIKE $1 OR p.codigo_barras = $2
                 OR EXISTS (SELECT 1 FROM productos_codigos pc
                            WHERE pc.producto_id = p.id AND pc.codigo_barras = $2) `;
      params.push(`%${buscar}%`, buscar);
    }

    query += ` GROUP BY p.id ORDER BY p.nombre LIMIT 50`;

    const resultado = await pool.query(query, params);
    res.json(resultado.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener productos' });
  }
});

// Trae el stock actual de un solo producto
app.get('/api/productos/:id/stock', async (req, res) => {
  try {
    const { id } = req.params;
    const resultado = await pool.query(
      `SELECT COALESCE(SUM(
         CASE WHEN tipo = 'venta' THEN -cantidad ELSE cantidad END
       ), 0) AS stock
       FROM movimientos_stock WHERE producto_id = $1`,
      [id]
    );
    res.json({ producto_id: Number(id), stock: Number(resultado.rows[0].stock) });
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener stock' });
  }
});

// Trae el mapeo id_web -> precio y stock real (para el e-commerce)
app.get('/api/productos-web', async (req, res) => {
  try {
    const query = `
      SELECT 
        pw.id_web,
        p.precio,
        COALESCE(SUM(
          CASE WHEN m.tipo = 'venta' THEN -m.cantidad ELSE m.cantidad END
        ), 0) AS stock
      FROM productos_web pw
      JOIN productos p ON p.id = pw.producto_id
      LEFT JOIN movimientos_stock m ON m.producto_id = p.id
      GROUP BY pw.id_web, p.precio
    `;
    const resultado = await pool.query(query);
    res.json(resultado.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener productos web' });
  }
});

// Trae categorias y marcas para los desplegables del formulario
app.get('/api/categorias', async (req, res) => {
  try {
    const resultado = await pool.query('SELECT id, nombre FROM categorias ORDER BY nombre');
    res.json(resultado.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener categorias' });
  }
});

app.get('/api/marcas', async (req, res) => {
  try {
    const resultado = await pool.query('SELECT id, nombre FROM marcas ORDER BY nombre');
    res.json(resultado.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener marcas' });
  }
});

// Crea una marca nueva (si ya existe una igual, devuelve la existente)
app.post('/api/marcas', requireAdmin, async (req, res) => {
  const nombre = String((req.body && req.body.nombre) || '').trim().replace(/\s+/g, ' ');
  if (!nombre) return res.status(400).json({ error: 'Falta el nombre de la marca' });
  if (nombre.length > 60) return res.status(400).json({ error: 'El nombre es demasiado largo' });
  try {
    const existente = await pool.query(
      'SELECT id, nombre FROM marcas WHERE LOWER(nombre) = LOWER($1) LIMIT 1',
      [nombre]
    );
    if (existente.rows.length > 0) {
      return res.json({ ...existente.rows[0], ya_existia: true });
    }
    const nueva = await pool.query(
      'INSERT INTO marcas (nombre) VALUES ($1) RETURNING id, nombre',
      [nombre]
    );
    res.status(201).json(nueva.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al crear la marca' });
  }
});

// Trae el stock de todos los productos, con filtros opcionales por categoria y marca
app.get('/api/stock', async (req, res) => {
  const { categoria_id, marca_id } = req.query;

  try {
    let query = `
      SELECT 
        p.id,
        p.nombre,
        m.nombre AS marca,
        c.nombre AS categoria,
        COALESCE(SUM(
          CASE WHEN ms.tipo = 'venta' THEN -ms.cantidad ELSE ms.cantidad END
        ), 0) AS stock
      FROM productos p
      LEFT JOIN marcas m ON p.marca_id = m.id
      LEFT JOIN categorias c ON p.categoria_id = c.id
      LEFT JOIN movimientos_stock ms ON ms.producto_id = p.id
      WHERE 1=1
    `;
    const params = [];

    if (categoria_id) {
      params.push(categoria_id);
      query += ` AND p.categoria_id = $${params.length}`;
    }
    if (marca_id) {
      params.push(marca_id);
      query += ` AND p.marca_id = $${params.length}`;
    }

    query += `
      GROUP BY p.id, p.nombre, m.nombre, c.nombre
      ORDER BY c.nombre, m.nombre, p.nombre
    `;

    const resultado = await pool.query(query, params);
    res.json(resultado.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener el stock' });
  }
});

// Crea un producto nuevo
app.post('/api/productos', requireAdmin, async (req, res) => {
  const { nombre, codigo_barras, precio, marca_id, categoria_id } = req.body;

  if (!nombre || !precio) {
    return res.status(400).json({ error: 'Faltan datos: nombre y precio son obligatorios' });
  }

  try {
    const resultado = await pool.query(
      `INSERT INTO productos (nombre, codigo_barras, precio, marca_id, categoria_id, fecha_creacion)
       VALUES ($1, $2, $3, $4, $5, NOW()) RETURNING *`,
      [nombre, codigo_barras || null, precio, marca_id || null, categoria_id || null]
    );
    res.status(201).json(resultado.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al crear el producto' });
  }
});

// Actualizar precio de un producto. Se actualizan juntos:
//  1) los productos con el MISMO código de barras (por ejemplo, los colores de un mismo artículo), y
//  2) si pertenece a una línea (marca_id + linea_id), todos los de esa línea,
//     excepto Talle P y Talle RN, que siempre manejan precio propio.
app.patch('/api/productos/:id/precio', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { precio } = req.body;

  if (precio === undefined || isNaN(precio) || precio < 0) {
    return res.status(400).json({ error: 'Precio inválido' });
  }

  try {
    const productoActual = await pool.query(
      'SELECT id, nombre, codigo_barras, marca_id, linea_id FROM productos WHERE id = $1',
      [id]
    );
    if (productoActual.rows.length === 0) {
      return res.status(404).json({ error: 'Producto no encontrado' });
    }
    const { nombre, codigo_barras, marca_id, linea_id } = productoActual.rows[0];
    const codigo = (codigo_barras || '').trim();

    // Talle P o RN: siempre precio propio, nunca se agrupa
    const esTalleIndependiente = /talle\s+p(\s|$)/i.test(nombre) || /talle\s+rn/i.test(nombre);

    let result;
    if (esTalleIndependiente) {
      result = await pool.query(
        'UPDATE productos SET precio = $1 WHERE id = $2 RETURNING *',
        [precio, id]
      );
    } else {
      result = await pool.query(
        `UPDATE productos
         SET precio = $1
         WHERE id = $2::int
            OR ($3::text <> '' AND TRIM(codigo_barras) = $3::text)
            OR ($4::int IS NOT NULL
                AND marca_id = $5::int
                AND linea_id = $4::int
                AND nombre !~* 'talle\\s+p(\\s|$)'
                AND nombre !~* 'talle\\s+rn')
         RETURNING *`,
        [precio, id, codigo, linea_id, marca_id]
      );
    }

    res.json({ actualizados: result.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar precio' });
  }
});

// Historial de ventas de las últimas 24 horas
app.get('/api/movimientos/hoy', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT m.id, m.cantidad, m.fecha, m.metodo_pago, m.nota, m.venta_id, p.nombre, p.precio,
             (m.cantidad * p.precio) AS subtotal
      FROM movimientos_stock m
      JOIN productos p ON p.id = m.producto_id
      WHERE m.tipo = 'venta'
        AND m.canal = 'local'
        AND m.fecha >= NOW() - INTERVAL '24 hours'
      ORDER BY m.fecha DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al traer historial' });
  }
});

// Actualiza el codigo de barras de un producto ya existente
app.patch('/api/productos/:id/codigo-barras', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { codigo_barras } = req.body;

  if (!codigo_barras) {
    return res.status(400).json({ error: 'Falta el codigo de barras' });
  }

  try {
    const resultado = await pool.query(
      `UPDATE productos SET codigo_barras = $1 WHERE id = $2 RETURNING *`,
      [codigo_barras, id]
    );
    if (resultado.rows.length === 0) {
      return res.status(404).json({ error: 'Producto no encontrado' });
    }
    res.json(resultado.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al actualizar el codigo de barras' });
  }
});

// Registra una venta: descuenta stock de forma atómica, no permite stock negativo
app.post('/api/ventas', requireAdmin, async (req, res) => {
  const { producto_id, canal, cantidad, nota, metodo_pago, venta_id } = req.body;

  if (!producto_id || !canal || !cantidad || cantidad <= 0) {
    return res.status(400).json({ error: 'Faltan datos o cantidad inválida' });
  }
  if (!['local', 'web'].includes(canal)) {
    return res.status(400).json({ error: 'Canal inválido' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const productoResult = await client.query(
      `SELECT id FROM productos WHERE id = $1 FOR UPDATE`,
      [producto_id]
    );
    if (productoResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Producto no encontrado' });
    }

    const stockResult = await client.query(
      `SELECT COALESCE(SUM(
         CASE WHEN tipo = 'venta' THEN -cantidad ELSE cantidad END
       ), 0) AS stock
       FROM movimientos_stock WHERE producto_id = $1`,
      [producto_id]
    );
    const stockActual = Number(stockResult.rows[0].stock);

    if (stockActual < cantidad) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Stock insuficiente', stock_disponible: stockActual });
    }

    const insertResult = await client.query(
      `INSERT INTO movimientos_stock (producto_id, canal, tipo, cantidad, fecha, nota, metodo_pago, venta_id)
       VALUES ($1, $2, 'venta', $3, NOW(), $4, $5, $6) RETURNING *`,
      [producto_id, canal, cantidad, nota || null, metodo_pago || null, venta_id || null]
    );

    await client.query('COMMIT');
    res.status(201).json(insertResult.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error.message);
    res.status(500).json({ error: 'Error al registrar la venta' });
  } finally {
    client.release();
  }
});

// Registra ingreso, ajuste o devolución (suma o resta stock según el caso)
app.post('/api/movimientos', requireAdmin, async (req, res) => {
  const { producto_id, canal, tipo, cantidad, nota } = req.body;

  if (!producto_id || !canal || !tipo || cantidad === undefined) {
    return res.status(400).json({ error: 'Faltan datos' });
  }
  if (!['ingreso', 'ajuste', 'devolucion'].includes(tipo)) {
    return res.status(400).json({ error: 'Para ventas usá /api/ventas' });
  }

  try {
    const resultado = await pool.query(
      `INSERT INTO movimientos_stock (producto_id, canal, tipo, cantidad, fecha, nota)
       VALUES ($1, $2, $3, $4, NOW(), $5) RETURNING *`,
      [producto_id, canal, tipo, cantidad, nota || null]
    );
    res.status(201).json(resultado.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al registrar el movimiento' });
  }
});

// Crea un pedido nuevo (lo llama el checkout de la pagina web)
// Descuenta stock de forma atómica por cada producto, igual que /api/ventas.
// Si algún producto no tiene stock suficiente, se cancela todo el pedido.
app.post('/api/pedidos', async (req, res) => {
  const {
    cliente_nombre,
    cliente_telefono,
    cliente_email,
    direccion,
    localidad,
    codigo_postal,
    items,
    total,
    metodo_pago
  } = req.body;

  if (!cliente_nombre || !direccion || !items || !total) {
    return res.status(400).json({ error: 'Faltan datos obligatorios del pedido' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'El pedido no tiene productos' });
  }
  for (const item of items) {
    const cant = Number(item && item.cantidad);
    if (!Number.isInteger(cant) || cant <= 0) {
      return res.status(400).json({ error: 'Cantidad inválida en el pedido' });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Para cada item del carrito, traducir id_web -> producto_id real,
    //    bloquear la fila del producto, chequear stock y descontar.
    let montoProductos = 0;
    for (const item of items) {
      const idWeb = item.id;
      const cantidad = Number(item.cantidad);

      const pwResult = await client.query(
  `SELECT pw.producto_id, p.precio
   FROM productos_web pw
   JOIN productos p ON p.id = pw.producto_id
   WHERE pw.id_web = $1
   FOR UPDATE OF p`,
  [idWeb]
);

      if (pwResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Producto no encontrado: ${idWeb}` });
      }

      const productoId = pwResult.rows[0].producto_id;
      const precioReal = Number(pwResult.rows[0].precio);
      montoProductos += precioReal * cantidad;
      
      const stockResult = await client.query(
        `SELECT COALESCE(SUM(
           CASE WHEN tipo = 'venta' THEN -cantidad ELSE cantidad END
         ), 0) AS stock
         FROM movimientos_stock WHERE producto_id = $1`,
        [productoId]
      );
      const stockActual = Number(stockResult.rows[0].stock);

      if (stockActual < cantidad) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: `Sin stock suficiente para "${item.nombre}"`,
          stock_disponible: stockActual
        });
      }

      await client.query(
        `INSERT INTO movimientos_stock (producto_id, canal, tipo, cantidad, fecha, nota)
         VALUES ($1, 'web', 'venta', $2, NOW(), $3)`,
        [productoId, cantidad, `Pedido web - ${item.nombre}`]
      );
    }
let costoEnvioReal = 0;
if (direccion !== 'Retiro en el local') {
  try {
    const distanciaKm = await calcularDistanciaKm(`${direccion}, ${localidad}, Argentina`);
    const resultadoEnvio = calcularCostoEnvio(distanciaKm, montoProductos);
    if (resultadoEnvio.costo === null) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Para tu zona el envío se cotiza por WhatsApp. Contactanos antes de confirmar.' });
    }
    costoEnvioReal = resultadoEnvio.costo;
  } catch (err) {
    await client.query('ROLLBACK');
    return res.status(400).json({ error: 'No se pudo verificar el costo de envío. Verificá la dirección.' });
  }
}
const totalReal = montoProductos + costoEnvioReal;
    
    // 2. Ya descontado el stock de todos los items, crear el pedido.
    const numero_seguimiento = 'P' + Date.now().toString(36).toUpperCase().slice(-6);
    const resultado = await client.query(
      `INSERT INTO pedidos
        (cliente_nombre, cliente_telefono, cliente_email, direccion, localidad, codigo_postal, items, total, metodo_pago, estado, numero_seguimiento, fecha)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pendiente', $10, NOW())
       RETURNING *`,
      [cliente_nombre, cliente_telefono || null, cliente_email || null, direccion, localidad || null, codigo_postal || null, JSON.stringify(items), totalReal, metodo_pago || null, numero_seguimiento]
    );

    await client.query('COMMIT');

    const pedidoCreado = resultado.rows[0];

    if (pedidoCreado.cliente_email) {
      enviarEmailConfirmacion(pedidoCreado);
    }

    res.status(201).json(pedidoCreado);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(error.message);
    res.status(500).json({ error: 'Error al crear el pedido' });
  } finally {
    client.release();
  }
});
// Lista todos los pedidos (solo para el panel de administracion, requiere clave)
app.get('/api/pedidos', requireAdmin, async (req, res) => {
  try {
    const resultado = await pool.query(
      `SELECT * FROM pedidos ORDER BY fecha DESC`
    );
    res.json(resultado.rows);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al obtener pedidos' });
  }
});

// Cambia el estado de un pedido (lo usa el panel de administracion, nunca el cliente)
app.patch('/api/pedidos/:id/estado', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { estado } = req.body;

  const estadosValidos = ['pendiente', 'preparando', 'en_camino', 'entregado'];
  if (!estadosValidos.includes(estado)) {
    return res.status(400).json({ error: 'Estado inválido' });
  }

  try {
    const resultado = await pool.query(
      `UPDATE pedidos SET estado = $1 WHERE id = $2 RETURNING *`,
      [estado, id]
    );
    if (resultado.rows.length === 0) {
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    res.json(resultado.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al actualizar el estado del pedido' });
  }
});

// Consulta el estado actual de UN pedido por su número de seguimiento (lo usa "Mis Pedidos" del cliente)
app.get('/api/pedidos/tracking/:numero', async (req, res) => {
  const { numero } = req.params;
  try {
    const resultado = await pool.query(
      `SELECT * FROM pedidos WHERE numero_seguimiento = $1`,
      [numero]
    );
    if (resultado.rows.length === 0) {
      return res.status(404).json({ error: 'Pedido no encontrado' });
    }
    res.json(resultado.rows[0]);
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al consultar el pedido' });
  }
});

// Crea una preferencia de pago en Mercado Pago (checkout con tarjeta)
app.post('/api/crear-preferencia', async (req, res) => {
  const { items, cliente_email } = req.body;

  if (!items || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Faltan items para crear la preferencia' });
  }

  try {
    const preferenceItems = items.map(item => ({
      title: item.nombre,
      quantity: Number(item.cantidad),
      unit_price: Number(item.precio),
      currency_id: 'ARS'
    }));

    const preference = new Preference(mercadopago);

    const resultado = await preference.create({
      body: {
        items: preferenceItems,
        payer: cliente_email ? { email: cliente_email } : undefined,
        back_urls: {
          success: 'https://parcoiris.com.ar',
          failure: 'https://parcoiris.com.ar',
          pending: 'https://parcoiris.com.ar'
        },
        auto_return: 'approved'
      }
    });

    res.status(201).json({
      preference_id: resultado.id,
      init_point: resultado.init_point,
      sandbox_init_point: resultado.sandbox_init_point
    });
  } catch (error) {
    console.error(error.message);
    res.status(500).json({ error: 'Error al crear la preferencia de pago' });
  }
});

// Dirección fija del local
const ORIGEN_DIRECCION = 'Hipólito Irigoyen 520, Manuel Alberti, Pilar, Buenos Aires, Argentina';

async function calcularDistanciaKm(direccionDestino) {
  const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${encodeURIComponent(ORIGEN_DIRECCION)}&destinations=${encodeURIComponent(direccionDestino)}&units=metric&key=${process.env.GOOGLE_MAPS_API_KEY}`;
  const res = await fetch(url);
  const data = await res.json();
  console.log('Respuesta de Google:', JSON.stringify(data));

  if (data.status !== 'OK') {
    throw new Error('Error al calcular la distancia: ' + data.status + ' - ' + (data.error_message || ''));
  }
  const elemento = data.rows[0]?.elements[0];
  if (!elemento || elemento.status !== 'OK') {
    throw new Error('No se pudo encontrar esa dirección o no hay ruta disponible: ' + (elemento?.status || 'sin datos'));
  }
  return elemento.distance.value / 1000;
}

function calcularCostoEnvio(distanciaKm, montoCompra) {
  if (distanciaKm <= 5) {
    if (montoCompra >= 50000) return { costo: 0, mensaje: 'Envío gratis' };
    return { costo: 2000, mensaje: null, falta_para_gratis: 50000 - montoCompra };
  }
  if (distanciaKm <= 10) {
    if (montoCompra >= 70000) return { costo: 0, mensaje: 'Envío gratis' };
    return { costo: 4000, mensaje: null, falta_para_gratis: 70000 - montoCompra };
  }
  if (distanciaKm <= 15) {
    if (montoCompra >= 110000) return { costo: 0, mensaje: 'Envío gratis' };
    return { costo: 6000, mensaje: null, falta_para_gratis: 110000 - montoCompra };
  }
  if (distanciaKm <= 25) {
    if (montoCompra >= 180000) return { costo: 0, mensaje: 'Envío gratis' };
    return { costo: 12000, mensaje: null, falta_para_gratis: 180000 - montoCompra };
  }
  return { costo: null, mensaje: 'Envío a cotizar por WhatsApp' };
}
app.post('/api/calcular-envio', async (req, res) => {
  const { direccion, montoCompra } = req.body;
  if (!direccion) {
    return res.status(400).json({ error: 'Falta la dirección' });
  }
  try {
    const distanciaKm = await calcularDistanciaKm(direccion);
    const resultado = calcularCostoEnvio(distanciaKm, Number(montoCompra) || 0);
    res.json({
      distancia_km: Math.round(distanciaKm * 10) / 10,
      costo_envio: resultado.costo,
      mensaje: resultado.mensaje,
      falta_para_gratis: resultado.falta_para_gratis || null
    });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: 'No se pudo calcular el envío. Revisá la dirección ingresada.' });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor corriendo en http://localhost:${PORT}`);
});
