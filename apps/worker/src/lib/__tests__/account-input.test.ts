import { describe, it, expect } from 'vitest';
import { normalizeAccessToken, normalizeAppSecret, normalizeVerifyToken, normalizeIgUserId, translateValidationError } from '../account-input.js';

describe('入力の整形（T-927 #11）', () => {
  it('トークン: 改行・全角空白・ゼロ幅文字・引用符・Bearer を除く', () => {
    expect(normalizeAccessToken('　"Bearer IGAA​bc d\n"﻿')).toBe('IGAAbcd');
  });
  it('App Secret: 空白・改行・ゼロ幅を全て除き、空は null', () => {
    expect(normalizeAppSecret(' ab12​ cd\n34　')).toBe('ab12cd34');
    expect(normalizeAppSecret('  \n')).toBeNull();
    expect(normalizeAppSecret(undefined)).toBeUndefined();
  });
  it('Verify Token: 前後と不可視文字のみ除き、内側は保つ', () => {
    expect(normalizeVerifyToken('　my token​\n')).toBe('my token');
    expect(normalizeVerifyToken('')).toBeNull();
  });
  it('IG User ID: 全角数字・不可視文字を整形', () => {
    expect(normalizeIgUserId('１２３​ 4\n')).toBe('1234');
  });
  it('App Secret 未設定の案内に具体的な場所が入る', () => {
    expect(translateValidationError('Instagram App Secret is required for appsecret_proof')).toMatch(/Instagram app secret.*ベーシック.*アプリシークレット/);
  });
});
