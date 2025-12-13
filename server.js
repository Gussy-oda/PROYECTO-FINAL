// server.js
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcrypt');
const app = express();
const path = require('path');
const mysql = require('mysql2');
const multer = require('multer');
const fs = require('fs');
const ExcelJS = require('exceljs'); // Módulo para la exportación a Excel
require('dotenv').config();

// --- CONFIGURACIÓN DEL SERVIDOR Y DB ---
const PORT = process.env.PORT || 3000;

const connection = mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,      
    password: process.env.DB_PASSWORD, 
    database: process.env.DB_DATABASE, 
    timezone: 'America/Tijuana'
});

connection.connect(err => {
    if (err) {
        console.error('Error conectando a MySQL:', err);
        return;
    }
    console.log('Conexión exitosa a MySQL.');
});

// --- MIDDLEWARES DE EXPRESS Y SESIONES ---

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

app.use(session({
    secret: process.env.SESSION_SECRET || 'CADENA_SECRETA_LARGA_Y_COMPLEJA',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 1000 * 60 * 60 * 24 } 
}));

// Servir archivos estáticos y subidos
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// --- CONFIGURACIÓN DE MULTER (Subida de Archivos) ---

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const uploadPath = path.join(__dirname, 'uploads');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath);
        }
        cb(null, uploadPath); 
    },
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname);
        cb(null, 'historial-' + Date.now() + ext);
    }
});

const upload = multer({ storage: storage });


// --- MIDDLEWARES DE SEGURIDAD (ROLES) ---

function requireRole(allowedRoles) {
    return (req, res, next) => {
        if (req.session.isAuth && allowedRoles.includes(req.session.rol)) {
            return next(); 
        } else if (req.session.isAuth) {
            return res.status(403).send('Acceso denegado. Rol no autorizado para esta función.');
        }
        res.redirect('/login.html');
    };
}


// --- RUTAS DE SESIÓN ---

app.post('/login', (req, res) => {
    const { nombre_usuario, password } = req.body;

    const query = 'SELECT * FROM USUARIOS WHERE username = ?';
    connection.query(query, [nombre_usuario], async (err, results) => {
        if (err) return res.status(500).send('Error interno del servidor.');
        if (results.length === 0) {
            return res.send('<script>alert("Usuario o contraseña incorrectos."); window.location.href="/login.html";</script>');
        }

        const user = results[0];
        const match = await bcrypt.compare(password, user.password_hash);

        if (match) {
            req.session.isAuth = true;
            req.session.username = user.username;
            req.session.rol = user.rol; 

            if (user.rol === 'admin') {
                res.redirect('/admin_dashboard.html');
            } else if (user.rol === 'medico') {
                res.redirect('/medico_pacientes.html');
            } else if (user.rol === 'paramedico') {
                res.redirect('/paramedico_organos.html');
            } else {
                res.redirect('/index.html');
            }
        } else {
            res.send('<script>alert("Usuario o contraseña incorrectos."); window.location.href="/login.html";</script>');
        }
    });
});

app.post('/registro', async (req, res) => {
    const { nombre_usuario, password, codigo_acceso, nombre_completo } = req.body;
    
    const queryCodigo = 'SELECT tipo_usuario FROM codigos_acceso WHERE codigo = ?';
    
    connection.query(queryCodigo, [codigo_acceso], async (err, resultsCodigo) => {
        if (err) return res.status(500).send('Error en el servidor al verificar código.');
        if (resultsCodigo.length === 0) {
            return res.send('<script>alert("Código de acceso inválido."); window.location.href="/registro.html";</script>');
        }

        const rolAsignado = resultsCodigo[0].tipo_usuario; 
        
        const saltRounds = 10;
        const hashedPassword = await bcrypt.hash(password, saltRounds);
        
        const queryInsert = 'INSERT INTO USUARIOS (nombre, username, password_hash, rol) VALUES (?, ?, ?, ?)';
        
        connection.query(queryInsert, [nombre_completo || nombre_usuario, nombre_usuario, hashedPassword, rolAsignado], (err, results) => {
            if (err) {
                if (err.code === 'ER_DUP_ENTRY') {
                    return res.send('<script>alert("Error: El nombre de usuario ya está en uso."); window.location.href="/registro.html";</script>');
                }
                return res.status(500).send('Error al registrar usuario.');
            }
            
            res.send('<script>alert("Registro exitoso. Por favor, inicia sesión."); window.location.href="/login.html";</script>');
        });
    });
});

app.get('/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) return res.redirect('/');
        res.clearCookie('connect.sid');
        res.redirect('/login.html');
    });
});


// ------------------------------------
// --- RUTAS CRUD DEL MÉDICO ---
// ------------------------------------

// Ruta para CREAR (C) un paciente
app.post('/api/pacientes/add', requireRole(['medico']), upload.single('historial_pdf'), (req, res) => {
    const { nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado } = req.body;

    let pdfPath = null;
    if (req.file) {
        pdfPath = 'uploads/' + req.file.filename; 
    }

    const query = 'INSERT INTO PACIENTES (nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado, historia_clinica_pdf, ultima_actualizacion) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())';

    connection.query(query, [nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado || 'EN ESPERA', pdfPath], (err, results) => {
        if (err) {
            console.error('Error al registrar paciente:', err);
            return res.status(500).json({ success: false, message: 'Error interno al registrar paciente.' });
        }
        res.status(201).json({ success: true, message: 'Paciente registrado exitosamente. ID: ' + results.insertId });
    });
});

/**
 * El paciente (Receptor) puede recibir de un órgano (Donante).
 */
app.get('/api/pacientes/all', requireRole(['medico', 'admin']), (req, res) => {
    // Consulta SQL con LEFT JOIN para contar los órganos DONADORES DISPONIBLES (match)
    // El campo 'matches_disponibles' contará cuántos órganos cumplen los criterios de match
    const query = `
        SELECT 
            P.paciente_id, 
            P.nombre, 
            P.edad, 
            P.sexo, 
            P.tipo_sangre, 
            P.enfermedad, 
            P.organo_necesita, 
            P.estado, 
            P.historia_clinica_pdf, 
            DATE_FORMAT(P.ultima_actualizacion, "%Y-%m-%d %H:%i:%s") as ultima_actualizacion,
            COUNT(O.organo_id) AS matches_disponibles
        FROM PACIENTES P
        LEFT JOIN ORGANOS O ON 
            -- 1. Coincidencia de Órgano (Se usa TRIM/LOWER para evitar problemas de espacios y mayúsculas)
            TRIM(LOWER(P.organo_necesita)) = TRIM(LOWER(O.nombre_organo)) AND
            -- 2. El órgano debe estar DISPONIBLE y sin match asignado
            O.estado = 'DISPONIBLE' AND
            O.paciente_match_id IS NULL AND
            -- 3. Lógica de Compatibilidad de Sangre (Donante: O.tipo_sangre -> Receptor: P.tipo_sangre)
            (
                -- Receptor AB+ (Universal) es compatible con TODOS
                P.tipo_sangre = 'AB+' OR
                -- Receptor A+ es compatible con A+, A-, O+, O-
                (P.tipo_sangre = 'A+' AND O.tipo_sangre IN ('A+', 'A-', 'O+', 'O-')) OR
                -- Receptor B+ es compatible con B+, B-, O+, O-
                (P.tipo_sangre = 'B+' AND O.tipo_sangre IN ('B+', 'B-', 'O+', 'O-')) OR
                -- Receptor O+ es compatible con O+, O-
                (P.tipo_sangre = 'O+' AND O.tipo_sangre IN ('O+', 'O-')) OR
                -- Receptor AB- es compatible con A-, B-, AB-, O-
                (P.tipo_sangre = 'AB-' AND O.tipo_sangre IN ('A-', 'B-', 'AB-', 'O-')) OR
                -- Receptor A- es compatible con A-, O-
                (P.tipo_sangre = 'A-' AND O.tipo_sangre IN ('A-', 'O-')) OR
                -- Receptor B- es compatible con B-, O-
                (P.tipo_sangre = 'B-' AND O.tipo_sangre IN ('B-', 'O-')) OR
                -- Receptor O- (Universal) es compatible solo con O-
                (P.tipo_sangre = 'O-' AND O.tipo_sangre = 'O-')
            )
        GROUP BY P.paciente_id
        ORDER BY P.paciente_id DESC
    `;

    connection.query(query, (err, results) => {
        if (err) {
            console.error('Error al obtener pacientes:', err);
            return res.status(500).json({ success: false, message: 'Error interno al consultar la base de datos.' });
        }
        // Cada paciente ahora tendrá un campo 'matches_disponibles'
        res.json({ success: true, pacientes: results });
    });
});

// Ruta para ACTUALIZAR (U) un paciente por ID (PUT)
app.put('/api/pacientes/update/:id', requireRole(['medico']), (req, res) => {
    const pacienteId = req.params.id;
    // Solo permitimos que se actualicen estos campos desde el formulario de edición
    const { nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado } = req.body;

    const query = `
        UPDATE PACIENTES 
        SET nombre = ?, edad = ?, sexo = ?, tipo_sangre = ?, enfermedad = ?, organo_necesita = ?, estado = ?, ultima_actualizacion = NOW()
        WHERE paciente_id = ?
    `;

    connection.query(query, [nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado, pacienteId], (err, results) => {
        if (err) {
            console.error('Error al actualizar paciente:', err);
            return res.status(500).json({ success: false, message: 'Error interno al actualizar paciente.' });
        }
        if (results.affectedRows === 0) {
            return res.status(404).json({ success: false, message: 'Paciente no encontrado para actualizar.' });
        }
        res.json({ success: true, message: `Paciente ID ${pacienteId} actualizado correctamente.` });
    });
});

// Ruta para ELIMINAR (D) un paciente por ID (DELETE)
app.delete('/api/pacientes/delete/:id', requireRole(['medico']), (req, res) => {
    const pacienteId = req.params.id;

    // 1. Obtener la ruta del PDF antes de eliminar el registro
    const querySelectPdf = 'SELECT historia_clinica_pdf FROM PACIENTES WHERE paciente_id = ?';
    
    connection.query(querySelectPdf, [pacienteId], (err, results) => {
        if (err || results.length === 0) {
            console.error('Error al buscar PDF o paciente no encontrado:', err);
            // Si hay error o no hay paciente/pdf, continua con la eliminación de la DB
        } else {
            const pdfPath = results[0].historia_clinica_pdf;
            
            // 2. Si existe un PDF, intentar eliminar el archivo del sistema de archivos
            if (pdfPath && fs.existsSync(path.join(__dirname, pdfPath))) {
                fs.unlink(path.join(__dirname, pdfPath), (unlinkErr) => {
                    if (unlinkErr) {
                        console.error('Error al eliminar archivo PDF:', unlinkErr);
                    } else {
                        console.log(`Archivo PDF eliminado exitosamente: ${pdfPath}`);
                    }
                });
            }
        }
        
        // 3. Eliminar el registro de la base de datos
        const queryDelete = 'DELETE FROM PACIENTES WHERE paciente_id = ?';
        
        connection.query(queryDelete, [pacienteId], (deleteErr, deleteResults) => {
            if (deleteErr) {
                console.error('Error al eliminar paciente de la DB:', deleteErr);
                return res.status(500).json({ success: false, message: 'Error interno al eliminar paciente.' });
            }
            if (deleteResults.affectedRows === 0) {
                return res.status(404).json({ success: false, message: 'Paciente no encontrado.' });
            }
            res.json({ success: true, message: 'Paciente y archivos asociados eliminados correctamente.' });
        });
    });
});

// Ruta para EXPORTAR (Reporte) pacientes a Excel (Tarea II-C)
app.get('/api/pacientes/export', requireRole(['medico']), (req, res) => {
    const query = 'SELECT paciente_id, nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado, ultima_actualizacion FROM PACIENTES ORDER BY paciente_id DESC';

    connection.query(query, async (err, results) => {
        if (err) {
            console.error('Error al exportar pacientes:', err);
            return res.status(500).send('Error interno del servidor al generar el reporte.');
        }

        // Manejar el caso de NO DATOS
        if (results.length === 0) {
            return res.status(404).json({ 
                success: false, 
                message: 'No hay pacientes registrados para generar el reporte Excel.' 
            });
        }
        
        // Si hay datos, procede con la generación del Excel

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Reporte Pacientes');

        worksheet.columns = [
            { header: 'ID', key: 'paciente_id', width: 10 },
            { header: 'Nombre', key: 'nombre', width: 30 },
            { header: 'Edad', key: 'edad', width: 10 },
            { header: 'Sexo', key: 'sexo', width: 10 },
            { header: 'Tipo Sangre', key: 'tipo_sangre', width: 15 },
            { header: 'Enfermedad', key: 'enfermedad', width: 40 },
            { header: 'Órgano Necesita', key: 'organo_necesita', width: 20 },
            { header: 'Estado', key: 'estado', width: 15 },
            { header: 'Última Actualización', key: 'ultima_actualizacion', width: 25 }
        ];

        worksheet.addRows(results);

        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
            'Content-Disposition',
            'attachment; filename=Reporte_Pacientes_' + Date.now() + '.xlsx'
        );

        await workbook.xlsx.write(res);
        res.end();
    });
});

// Ruta para LEER (R) un paciente específico por ID (para edición/visualización)
app.get('/api/pacientes/:id', requireRole(['medico', 'admin']), (req, res) => {
    const pacienteId = req.params.id;
    const query = 'SELECT paciente_id, nombre, edad, sexo, tipo_sangre, enfermedad, organo_necesita, estado, historia_clinica_pdf FROM PACIENTES WHERE paciente_id = ?';

    connection.query(query, [pacienteId], (err, results) => {
        if (err) {
            console.error('Error al obtener paciente para edición:', err);
            return res.status(500).json({ success: false, message: 'Error interno al consultar la base de datos.' });
        }
        if (results.length === 0) {
            return res.status(404).json({ success: false, message: 'Paciente no encontrado.' });
        }
        // Devuelve el primer resultado (el paciente)
        res.json({ success: true, paciente: results[0] });
    });
});


// ------------------------------------
// --- RUTAS CRUD DEL ADMINISTRADOR (USUARIOS) ---
// ------------------------------------

// Ruta para LEER (R) todos los usuarios (para listado)
app.get('/api/admin/usuarios/all', requireRole(['admin']), (req, res) => {
    const query = 'SELECT usuario_id, nombre, username, rol FROM USUARIOS ORDER BY usuario_id ASC'; 

    connection.query(query, (err, results) => {
        if (err) {
            console.error('Error al obtener usuarios:', err);
            return res.status(500).json({ success: false, message: 'Error interno al consultar la base de datos.' });
        }
        res.json({ success: true, usuarios: results });
    });
});

// Ruta para LEER (R) un usuario específico por ID (para edición)
app.get('/api/admin/usuarios/:id', requireRole(['admin']), (req, res) => {
    const userId = req.params.id; 
    const query = 'SELECT usuario_id, nombre, username, rol FROM USUARIOS WHERE usuario_id = ?'; 

    connection.query(query, [userId], (err, results) => {
        if (err) {
            console.error('Error al obtener usuario para edición:', err);
            return res.status(500).json({ success: false, message: 'Error interno.' });
        }
        if (results.length === 0) {
            return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        }
        res.json({ success: true, usuario: results[0] });
    });
});


// Ruta para CREAR (C) y ACTUALIZAR (U) usuarios
app.post('/api/admin/usuario/save', requireRole(['admin']), async (req, res) => {
    const { usuario_id, nombre, username, rol, password } = req.body; 
    let query, values;
    
    // Si usuario_id está presente, es una ACTUALIZACIÓN (U)
    if (usuario_id) { 
        // Solo actualizamos nombre, username y rol.
        query = 'UPDATE USUARIOS SET nombre = ?, username = ?, rol = ? WHERE usuario_id = ?';
        values = [nombre, username, rol, usuario_id]; 

        connection.query(query, values, (err, results) => {
            if (err) {
                console.error('Error al actualizar usuario:', err);
                return res.status(500).json({ success: false, message: 'Error al actualizar usuario.' });
            }
            res.json({ success: true, message: `Usuario ID ${usuario_id} actualizado correctamente.` }); 
        });

    } else {
        // Si usuario_id NO está presente, es una CREACIÓN (C)
        if (!password) {
             return res.status(400).json({ success: false, message: 'La contraseña es requerida para nuevos usuarios.' });
        }
        
        try {
            const saltRounds = 10;
            const hashedPassword = await bcrypt.hash(password, saltRounds);

            query = 'INSERT INTO USUARIOS (nombre, username, password_hash, rol) VALUES (?, ?, ?, ?)';
            values = [nombre, username, hashedPassword, rol];
            
            connection.query(query, values, (err, results) => {
                if (err) {
                    if (err.code === 'ER_DUP_ENTRY') {
                        return res.status(409).json({ success: false, message: 'Error: El nombre de usuario ya está en uso.' });
                    }
                    console.error('Error al crear usuario:', err);
                    return res.status(500).json({ success: false, message: 'Error al crear usuario.' });
                }
                res.status(201).json({ success: true, message: 'Usuario creado exitosamente. ID: ' + results.insertId });
            });
            
        } catch (hashError) {
            console.error('Error al hashear contraseña:', hashError);
            res.status(500).json({ success: false, message: 'Error interno del servidor.' });
        }
    }
});


// Ruta para ELIMINAR (D) un usuario por ID
app.delete('/api/admin/usuarios/delete/:id', requireRole(['admin']), (req, res) => {
    const userId = req.params.id;

    const query = 'DELETE FROM USUARIOS WHERE usuario_id = ?'; 
    
    connection.query(query, [userId], (err, results) => {
        if (err) {
            console.error('Error al eliminar usuario:', err);
            return res.status(500).json({ success: false, message: 'Error interno al eliminar usuario.' });
        }
        if (results.affectedRows === 0) {
            return res.status(404).json({ success: false, message: 'Usuario no encontrado.' });
        }
        res.json({ success: true, message: 'Usuario eliminado correctamente.' });
    });
});


// ------------------------------------
// --- RUTAS CRUD DEL PARAMÉDICO (ÓRGANOS) ---
// ------------------------------------

/**
 * Ruta para CREAR (C) un registro de órgano. 
 */
app.post('/api/organos/add', requireRole(['paramedico', 'admin']), (req, res) => {
    // CORRECCIÓN: Se corrigió el typo de 'fehca_donacion' a 'fecha_donacion'
    const { nombre_organo, tipo_sangre, estado, fecha_donacion } = req.body; 
    const paciente_match_id = null; 

    // CORRECCIÓN: Se validó que fecha_donacion no esté vacío
    if (!nombre_organo || !tipo_sangre || !fecha_donacion) {
        return res.status(400).json({ success: false, message: 'Faltan campos obligatorios (nombre_organo, tipo_sangre y fecha_donacion).' });
    }

    const estadoOrgano = estado || 'DISPONIBLE';

    const query = `
        INSERT INTO ORGANOS 
        (nombre_organo, tipo_sangre, estado, paciente_match_id, fecha_donacion) 
        VALUES (?, ?, ?, ?, ?)
    `;

    connection.query(query, [nombre_organo, tipo_sangre, estadoOrgano, paciente_match_id, fecha_donacion], (err, results) => {
        if (err) {
            console.error('Error al registrar órgano:', err);
            return res.status(500).json({ success: false, message: 'Error interno al registrar el órgano.' }); 
        }
        res.status(201).json({ success: true, message: 'Órgano registrado exitosamente. ID: ' + results.insertId });
    });
});


// Ruta para LEER (R) todos los órganos (inventario).
app.get('/api/organos/all', requireRole(['paramedico', 'admin', 'medico']), (req, res) => {
    const query = `
        SELECT 
            organo_id, 
            nombre_organo, 
            tipo_sangre, 
            estado, 
            paciente_match_id,
            DATE_FORMAT(fecha_donacion, '%Y-%m-%d %H:%i') AS fecha_extraccion 
            /* Se usa fecha_donacion porque es el campo real en la DB.
             * Se le pone alias AS fecha_extraccion para que coincida 
             * con el nombre del campo en el formulario de registro/edición. */
        FROM ORGANOS
        ORDER BY fecha_donacion DESC
    `;
    
    connection.query(query, (err, results) => {
        if (err) {
            console.error('Error al obtener órganos:', err);
            return res.status(500).json({ success: false, message: 'Error interno al obtener el inventario de órganos.' });
        }
        res.json({ success: true, organos: results });
    });
});


/**
 * Ruta para LEER (R) un órgano por ID.
 */
app.get('/api/organos/:id', requireRole(['paramedico', 'admin']), (req, res) => {
    const organoId = req.params.id;
    
    const query = `
        SELECT 
            organo_id, 
            nombre_organo, 
            tipo_sangre, 
            estado, 
            paciente_match_id,
            DATE_FORMAT(fecha_donacion, '%Y-%m-%d %H:%i') AS fecha_extraccion 
        FROM ORGANOS 
        WHERE organo_id = ?
    `;

    connection.query(query, [organoId], (err, results) => {
        if (err) {
            console.error('Error al obtener órgano:', err);
            return res.status(500).json({ success: false, message: 'Error interno al obtener el órgano.' });
        }
        if (results.length === 0) {
            return res.status(404).json({ success: false, message: 'Órgano no encontrado.' });
        }
        res.json({ success: true, organo: results[0] });
    });
});


/**
 * Ruta para ACTUALIZAR (U) un órgano por ID.
 */
app.put('/api/organos/update/:id', requireRole(['paramedico', 'admin']), (req, res) => {
    const organoId = req.params.id;
    const { nombre_organo, tipo_sangre, estado, paciente_match_id } = req.body;
    
    if (!nombre_organo || !tipo_sangre || !estado) {
        return res.status(400).json({ success: false, message: 'Faltan campos obligatorios para actualizar el órgano.' });
    }

    // El campo paciente_match_id es opcional/puede ser null.
    const matchId = (paciente_match_id === '' || paciente_match_id === undefined) ? null : paciente_match_id;

    const query = `
        UPDATE ORGANOS 
        SET nombre_organo = ?, tipo_sangre = ?, estado = ?, paciente_match_id = ? 
        WHERE organo_id = ?
    `;

    connection.query(query, [nombre_organo, tipo_sangre, estado, matchId, organoId], (err, results) => {
        if (err) {
            console.error('Error al actualizar órgano:', err);
            return res.status(500).json({ success: false, message: 'Error interno al actualizar el órgano.' });
        }
        if (results.affectedRows === 0) {
            return res.status(404).json({ success: false, message: 'Órgano no encontrado.' });
        }
        res.json({ success: true, message: 'Órgano actualizado exitosamente.' });
    });
});


 // Ruta para ELIMINAR (D) un órgano por ID.
app.delete('/api/organos/delete/:id', requireRole(['paramedico', 'admin']), (req, res) => {
    const organoId = req.params.id;

    const query = 'DELETE FROM ORGANOS WHERE organo_id = ?';
    
    connection.query(query, [organoId], (err, results) => {
        if (err) {
            console.error('Error al eliminar órgano:', err);
            return res.status(500).json({ success: false, message: 'Error interno al eliminar órgano.' });
        }
        if (results.affectedRows === 0) {
            return res.status(404).json({ success: false, message: 'Órgano no encontrado.' });
        }
        res.json({ success: true, message: 'Órgano eliminado exitosamente.' });
    });
});

//* Ruta para EXPORTAR a Excel la tabla completa de órganos.

app.get('/api/organos/export/excel', requireRole(['paramedico', 'admin']), (req, res) => {
    // CORRECCIÓN: Se agregaron comillas simples a la cadena de formato de DATE_FORMAT en SQL.
    const query = "SELECT organo_id, nombre_organo, tipo_sangre, estado, paciente_match_id, DATE_FORMAT(fecha_donacion, '%Y-%m-%d %H:%i:%s') AS fecha_donacion_formateada FROM ORGANOS ORDER BY organo_id DESC";

    connection.query(query, async (err, results) => {
        if (err) {
            console.error('Error al consultar órganos para exportar:', err);
            return res.status(500).send('Error interno del servidor al obtener datos.');
        }

        if (results.length === 0) {
            return res.status(404).json({ 
                success: false, 
                message: 'No hay órganos registrados para generar el reporte Excel.' 
            });
        }
        
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Inventario de Órganos');

        // CORRECCIÓN: Se corrigieron las 'keys' del Excel para coincidir con la consulta SQL.
        worksheet.columns = [
            { header: 'ID Órgano', key: 'organo_id', width: 10 },
            { header: 'Órgano/Tejido', key: 'nombre_organo', width: 20 },
            { header: 'Tipo de Sangre', key: 'tipo_sangre', width: 15 },
            { header: 'Estado', key: 'estado', width: 15 },
            { header: 'Match ID', key: 'paciente_match_id', width: 10 }, 
            { header: 'Fecha de Donación', key: 'fecha_donacion_formateada', width: 25 }
        ];

        worksheet.addRows(results);
        
        // Estilos para el encabezado
        worksheet.getRow(1).eachCell((cell) => {
            cell.font = { bold: true };
            cell.fill = {
                type: 'pattern',
                pattern: 'solid',
                fgColor: { argb: 'FFE0E0E0' } // Gris claro
            };
        });

        // Configurar la respuesta HTTP para la descarga
        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
            'Content-Disposition',
            'attachment; filename=' + 'Inventario_Organos_' + Date.now() + '.xlsx'
        );

        // Escribir el libro de trabajo en el stream de respuesta
        await workbook.xlsx.write(res);
        res.end();
    });
});

// =================================================================
// --- FUNCIONALIDAD DE MATCH DE ÓRGANOS (PARAMÉDICO) ---
// =================================================================

/**
 * Ruta para obtener la ruta del PDF de un paciente. (Requiere ID de paciente)
 * **NO ESTABA EN EL CÓDIGO ORIGINAL, SE AGREGA PARA COMPLETAR**
 */
app.get('/api/pacientes/pdf/:id', requireRole(['medico', 'admin']), (req, res) => {
    const pacienteId = req.params.id;
    const query = 'SELECT historia_clinica_pdf FROM PACIENTES WHERE paciente_id = ?';
    
    connection.query(query, [pacienteId], (err, results) => {
        if (err || results.length === 0 || !results[0].historia_clinica_pdf) {
            return res.status(404).send('PDF no encontrado o ruta no registrada.');
        }
        
        const filePath = path.join(__dirname, results[0].historia_clinica_pdf);
        
        if (fs.existsSync(filePath)) {
            // Envía el archivo al cliente
            res.sendFile(filePath);
        } else {
            res.status(404).send('Archivo PDF no encontrado en el servidor.');
        }
    });
});


/**
 * Determina los tipos de sangre de paciente compatibles para un tipo de órgano donado.
 * Se asume compatibilidad estándar para donación de órganos (donante a receptor).
 * @param {string} organoTipoSangre - Tipo de sangre del órgano (Ej: 'O+').
 * @returns {string[]} - Array de tipos de sangre de paciente compatibles.
 */
function getCompatiblePatientBloodTypes(organoTipoSangre) {
    switch (organoTipoSangre) {
        case 'O-': return ['O-', 'O+', 'A-', 'A+', 'B-', 'B+', 'AB-', 'AB+']; // Donante Universal (puede donar a todos)
        case 'O+': return ['O+', 'A+', 'B+', 'AB+']; // Dona a todos los positivos
        case 'A-': return ['A-', 'A+', 'AB-', 'AB+'];
        case 'A+': return ['A+', 'AB+'];
        case 'B-': return ['B-', 'B+', 'AB-', 'AB+'];
        case 'B+': return ['B+', 'AB+'];
        case 'AB-': return ['AB-', 'AB+']; 
        case 'AB+': return ['AB+']; // Dona solo a AB+
        default: return [];
    }
}

/** * RUTA CORREGIDA: Se hizo más robusta la búsqueda al paciente compatible.
 * Prioriza pacientes en estado 'URGENTE'.
 */
app.get('/api/organos/match/:organoId', requireRole(['paramedico', 'admin']), (req, res) => {
    const organoId = req.params.organoId;

    // 1. Obtener detalles del órgano (solo si está DISPONIBLE y no tiene Match asignado)
    const queryOrgano = 'SELECT nombre_organo, tipo_sangre FROM ORGANOS WHERE organo_id = ? AND estado = "DISPONIBLE" AND (paciente_match_id IS NULL OR paciente_match_id = 0)';
    
    connection.query(queryOrgano, [organoId], (err, organoResults) => {
        if (err) {
            console.error('Error al buscar órgano para match:', err);
            return res.status(500).json({ success: false, message: 'Error interno del servidor al buscar el órgano.' });
        }
        if (organoResults.length === 0) {
            return res.status(404).json({ success: false, message: 'Órgano no encontrado, no disponible o ya asignado a un paciente.' });
        }

        const organo = organoResults[0];
        const organoName = organo.nombre_organo;
        const organoBloodType = organo.tipo_sangre;

        // 2. Determinar tipos de sangre de RECEPTOR compatibles con el DONANTE
        const compatibleBloodTypes = getCompatiblePatientBloodTypes(organoBloodType);

        if (compatibleBloodTypes.length === 0) {
             return res.status(400).json({ success: false, message: `Tipo de sangre del órgano (${organoBloodType}) es inválido para el match.` });
        }

        // 3. Buscar paciente compatible
        // Priorizar pacientes: 1. URGENTE, 2. EN_ESPERA. Deben necesitar el órgano y ser compatibles por sangre.
        const queryPaciente = `
            SELECT 
                paciente_id, nombre, edad, tipo_sangre, enfermedad, organo_necesita, estado 
            FROM PACIENTES 
            WHERE 
                -- Hacemos el match del órgano más robusto (ignora mayúsculas/minúsculas y espacios)
                TRIM(LOWER(organo_necesita)) = TRIM(LOWER(?)) 
                AND tipo_sangre IN (?) -- Esto usa la lista de tipos compatibles generada por JS
                AND estado IN ('URGENTE', 'EN_ESPERA')
            ORDER BY 
                CASE estado 
                    WHEN 'URGENTE' THEN 1 
                    WHEN 'EN_ESPERA' THEN 2 
                    ELSE 3 
                END, 
                paciente_id ASC
            LIMIT 10
        `;
        
        connection.query(queryPaciente, [organoName, compatibleBloodTypes], (err, pacienteResults) => {
            if (err) {
                console.error('Error al buscar paciente compatible:', err);
                return res.status(500).json({ success: false, message: 'Error interno del servidor al buscar paciente.' });
            }

            if (pacienteResults.length > 0) {
                const paciente = pacienteResults[0];
                res.json({ success: true, match: true, paciente: paciente, organo: organoName, bloodType: organoBloodType });
            } else {
                // Mensaje de error personalizado, que es el que el usuario estaba recibiendo.
                res.json({ success: true, match: false, message: 'No se encontró un paciente compatible en estado URGENTE o EN_ESPERA que sea compatible con sangre.' });
            }
        });
    });
});


// --- INICIO DEL SERVIDOR ---
app.listen(PORT, () => {
    console.log(`Servidor corriendo en http://localhost:${PORT}`);
});