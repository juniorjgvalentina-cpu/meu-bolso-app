const express = require('express');
const router = express.Router();
const pool = require('../db');
const { gerarToken } = require('../utils/token');
const { conferirPin, confirmarIdentidade, gerarHashPin, pinValido } = require('../utils/pin');
const autenticar = require('../middleware/autenticar');

// Confere se uma conta esta vencida na hora do login (alem do job diario,
// pra garantir que o status esteja sempre correto mesmo se o cron atrasar).
async function atualizarStatusSeVencido(client, conta) {
  if (conta.status_assinatura === 'vencido') return conta;
  const agora = new Date();
  const vencimento = conta.data_vencimento ? new Date(conta.data_vencimento) : null;
  if (vencimento && agora > vencimento) {
    await client.query(
      `UPDATE contas SET status_assinatura = 'vencido' WHERE id = $1`,
      [conta.id]
    );
    conta.status_assinatura = 'vencido';
  }
  return conta;
}

const PRAZO_CONTA_SEM_PIN = new Date('2026-12-19T00:00:00-03:00');

// Login por token: e a rota que roda toda vez que o app abre.
// Sem senha - so confere se o token salvo no aparelho ainda e valido.
router.post('/login', async (req, res) => {
  const { token } = req.body;
  if (!token) {
    return res.status(400).json({ erro: 'Token nao informado.' });
  }

  const client = await pool.connect();
  try {
    const membroResult = await client.query(
      `SELECT m.id, m.nome, m.telefone, m.papel, m.conta_id, (m.pin_hash IS NOT NULL) AS tem_pin
       FROM membros m WHERE m.token_acesso = $1`,
      [token]
    );

    if (membroResult.rows.length === 0) {
      return res.status(401).json({ erro: 'Token invalido. Faca login novamente.' });
    }

    const membro = membroResult.rows[0];

    const contaResult = await client.query(
      `SELECT id, plano, valor_plano, limite_membros, status_assinatura, data_vencimento
       FROM contas WHERE id = $1`,
      [membro.conta_id]
    );

    if (contaResult.rows.length === 0) {
      return res.status(404).json({ erro: 'Conta nao encontrada.' });
    }

    let conta = contaResult.rows[0];
    conta = await atualizarStatusSeVencido(client, conta);

    res.json({ membro, conta });
  } catch (err) {
    console.error('Erro no login:', err);
    res.status(500).json({ erro: 'Erro ao entrar. Tente novamente.' });
  } finally {
    client.release();
  }
});

// Recuperacao de acesso: quando a pessoa troca de aparelho ou perde o token.
// Confirma pelo telefone cadastrado e gera um token NOVO - os dados antigos
// continuam no servidor, nada e apagado.
router.post('/recuperar', async (req, res) => {
  const { telefone, pin } = req.body;
  if (!telefone || !telefone.trim()) {
    return res.status(400).json({ erro: 'Telefone e obrigatorio.' });
  }

  const telefoneLimpo = telefone.replace(/\D/g, '');

  const client = await pool.connect();
  try {
    const membroResult = await client.query(
      `SELECT m.id, m.nome, m.telefone, m.papel, m.conta_id, m.pin_hash, m.pin_tentativas, m.pin_bloqueado_ate FROM membros m
       WHERE m.telefone = $1
       ORDER BY (SELECT COUNT(*) FROM lancamentos l WHERE l.conta_id = m.conta_id) DESC, m.id ASC
       LIMIT 1`,
      [telefoneLimpo]
    );

    if (membroResult.rows.length === 0) {
      return res.status(404).json({ erro: 'Nenhum cadastro encontrado com esse telefone.' });
    }

    const membro = membroResult.rows[0];

    // Conta SEM PIN: so o telefone nao basta (qualquer um que saiba o numero
    // entraria). Ate o prazo abaixo ainda deixa entrar, pra dar tempo de todo
    // mundo criar o PIN (o app avisa); depois disso exige o PIN.
    if (!membro.pin_hash && new Date() >= PRAZO_CONTA_SEM_PIN) {
      return res.status(403).json({ erro: 'Sua conta ainda não tem PIN, e por segurança não dá pra entrar só com o telefone. Fale com o suporte do Meu Bolso pra liberar seu acesso.' });
    }

    // Quem criou PIN no cadastro precisa dele pra entrar num celular novo.
    // 5 erros seguidos bloqueiam por 15 minutos.
    if (membro.pin_hash) {
      if (membro.pin_bloqueado_ate && new Date(membro.pin_bloqueado_ate) > new Date()) {
        return res.status(429).json({ erro: 'Muitas tentativas erradas. Espere 15 minutos e tente de novo.', precisa_pin: true });
      }
      if (!pin) {
        return res.status(401).json({ erro: 'Digite seu PIN de 4 números.', precisa_pin: true });
      }
      if (!conferirPin(pin, membro.pin_hash)) {
        const tentativas = (membro.pin_tentativas || 0) + 1;
        if (tentativas >= 5) {
          await client.query(
            `UPDATE membros SET pin_tentativas = 0, pin_bloqueado_ate = NOW() + INTERVAL '15 minutes' WHERE id = $1`,
            [membro.id]
          );
          return res.status(429).json({ erro: 'PIN errado 5 vezes. Espere 15 minutos e tente de novo.', precisa_pin: true });
        }
        await client.query(`UPDATE membros SET pin_tentativas = $1 WHERE id = $2`, [tentativas, membro.id]);
        return res.status(401).json({ erro: `PIN errado. Você ainda tem ${5 - tentativas} tentativa(s).`, precisa_pin: true });
      }
      await client.query(`UPDATE membros SET pin_tentativas = 0, pin_bloqueado_ate = NULL WHERE id = $1`, [membro.id]);
    }

    const novoToken = gerarToken();

    await client.query(
      `UPDATE membros SET token_acesso = $1 WHERE id = $2`,
      [novoToken, membro.id]
    );

    const contaResult = await client.query(
      `SELECT id, plano, valor_plano, limite_membros, status_assinatura, data_vencimento
       FROM contas WHERE id = $1`,
      [membro.conta_id]
    );

    let conta = contaResult.rows[0];
    conta = await atualizarStatusSeVencido(client, conta);

    res.json({
      token: novoToken,
      membro: { id: membro.id, nome: membro.nome, telefone: membro.telefone, papel: membro.papel },
      conta
    });
  } catch (err) {
    console.error('Erro na recuperacao:', err);
    res.status(500).json({ erro: 'Erro ao recuperar acesso. Tente novamente.' });
  } finally {
    client.release();
  }
});

// Edita nome e/ou telefone do proprio perfil (tela de Configuracoes).
router.put('/perfil', autenticar, async (req, res) => {
  const { nome, telefone } = req.body;

  if ((!nome || !nome.trim()) && (!telefone || !telefone.trim())) {
    return res.status(400).json({ erro: 'Informe nome ou telefone pra atualizar.' });
  }

  const campos = [];
  const valores = [];
  let indice = 1;

  if (nome && nome.trim()) {
    campos.push(`nome = $${indice}`);
    valores.push(nome.trim());
    indice++;
  }
  if (telefone && telefone.trim()) {
    const telefoneLimpo = telefone.replace(/\D/g, '');
    if (telefoneLimpo.length < 10) {
      return res.status(400).json({ erro: 'Telefone invalido.' });
    }
    const emUso = await pool.query(
      `SELECT 1 FROM membros WHERE telefone = $1 AND id != $2 LIMIT 1`,
      [telefoneLimpo, req.membro.id]
    );
    if (emUso.rows.length > 0) {
      return res.status(400).json({ erro: 'Esse telefone ja esta em uso em outro cadastro.' });
    }
    campos.push(`telefone = $${indice}`);
    valores.push(telefoneLimpo);
    indice++;
  }

  valores.push(req.membro.id);

  try {
    const result = await pool.query(
      `UPDATE membros SET ${campos.join(', ')} WHERE id = $${indice} RETURNING id, nome, telefone, papel`,
      valores
    );
    res.json({ membro: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ erro: 'Esse telefone ja esta em uso nessa conta.' });
    }
    console.error('Erro ao editar perfil:', err);
    res.status(500).json({ erro: 'Erro ao salvar perfil.' });
  }
});

// Exclui o cadastro permanentemente. Se for o dono da conta, apaga a conta
// inteira (todos os membros, lancamentos, tudo - por causa do ON DELETE
// CASCADE do banco). Se for um membro comum, apaga so o proprio login e os
// proprios lancamentos, sem mexer na conta compartilhada dos outros.
router.delete('/perfil', autenticar, async (req, res) => {
  try {
    if (req.membro.papel === 'dono') {
      await pool.query(`DELETE FROM contas WHERE id = $1`, [req.conta.id]);
    } else {
      await pool.query(`DELETE FROM membros WHERE id = $1`, [req.membro.id]);
    }
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Erro ao excluir cadastro:', err);
    res.status(500).json({ erro: 'Erro ao excluir cadastro. Tente novamente.' });
  }
});

// Criar ou trocar o PIN de seguranca (Configuracoes).
router.put('/perfil/pin', autenticar, async (req, res) => {
  const { pin_atual, telefone, pin_novo } = req.body;
  if (!pinValido(pin_novo)) {
    return res.status(400).json({ erro: 'O PIN novo precisa ter 4 numeros.' });
  }
  try {
    const conf = await confirmarIdentidade(pool, req.membro.id, { pin: pin_atual, telefone });
    if (!conf.ok) return res.status(conf.status).json({ erro: conf.erro });
    await pool.query(
      `UPDATE membros SET pin_hash = $1, pin_tentativas = 0, pin_bloqueado_ate = NULL WHERE id = $2`,
      [gerarHashPin(pin_novo), req.membro.id]
    );
    res.json({ status: 'ok' });
  } catch (err) {
    console.error('Erro ao salvar PIN:', err);
    res.status(500).json({ erro: 'Erro ao salvar o PIN.' });
  }
});

// Zerar tudo e comecar de novo: apaga lancamentos, contas a pagar/receber,
// cartoes (e faturas), dicionario, metas e orcamentos da conta. O cadastro,
// as pessoas da conta e a assinatura continuam. So o dono pode, e precisa
// confirmar com PIN (ou telefone, se ainda nao tem PIN). Da pra criar um
// PIN novo junto.
router.post('/conta/zerar', autenticar, async (req, res) => {
  if (req.membro.papel !== 'dono') {
    return res.status(403).json({ erro: 'Só o dono da conta pode zerar tudo.' });
  }
  const { pin, telefone, pin_novo } = req.body;
  if (pin_novo !== undefined && pin_novo !== null && pin_novo !== '' && !pinValido(pin_novo)) {
    return res.status(400).json({ erro: 'O PIN novo precisa ter 4 numeros.' });
  }

  const client = await pool.connect();
  try {
    const conf = await confirmarIdentidade(client, req.membro.id, { pin, telefone });
    if (!conf.ok) return res.status(conf.status).json({ erro: conf.erro });

    await client.query('BEGIN');
    const contaId = req.conta.id;
    await client.query(`DELETE FROM contas_pendentes WHERE conta_id = $1`, [contaId]);
    await client.query(`DELETE FROM lancamentos WHERE conta_id = $1`, [contaId]);
    await client.query(`DELETE FROM faturas_iniciais WHERE conta_id = $1`, [contaId]);
    await client.query(`DELETE FROM cartoes WHERE conta_id = $1`, [contaId]);
    await client.query(`DELETE FROM itens_conhecidos WHERE conta_id = $1`, [contaId]);
    await client.query(`DELETE FROM metas WHERE conta_id = $1`, [contaId]);
    await client.query(`DELETE FROM orcamentos WHERE conta_id = $1`, [contaId]);
    if (pin_novo) {
      await client.query(
        `UPDATE membros SET pin_hash = $1, pin_tentativas = 0, pin_bloqueado_ate = NULL WHERE id = $2`,
        [gerarHashPin(pin_novo), req.membro.id]
      );
    }
    await client.query('COMMIT');
    res.json({ status: 'ok' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Erro ao zerar conta:', err);
    res.status(500).json({ erro: 'Erro ao zerar. Nada foi apagado, tente de novo.' });
  } finally {
    client.release();
  }
});

module.exports = router;
