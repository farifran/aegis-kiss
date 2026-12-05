/**
 * @license
 * SPDX-License-Identifier: MIT
 * VERSÃO: Standard AES-GCM
 */

const SALT_LEN = 16;
const IV_LEN = 12;
const BASE64_CHUNK_SIZE = 8192;

function uint8ArrayToBase64(bytes: Uint8Array): string {
    const chunks: string[] = [];
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
        const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
        chunks.push(String.fromCharCode(...chunk));
    }
    return btoa(chunks.join(''));
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
    const enc = new TextEncoder();
    const exactSalt = new Uint8Array(salt);
    return crypto.subtle.importKey("raw", enc.encode(password), { name: "PBKDF2" }, false, ["deriveKey"])
        .then(keyMaterial => crypto.subtle.deriveKey(
            { name: "PBKDF2", salt: exactSalt, iterations: 100000, hash: "SHA-256" },
            keyMaterial, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
        ));
}

export async function encrypt(text: string, password: string): Promise<string> {
    const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
    const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
    const key = await deriveKey(password, salt);
    const enc = new TextEncoder();
    
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(text));
    
    // Concatena: SALT + IV + DADOS
    const combined = new Uint8Array(salt.length + iv.length + encrypted.byteLength);
    combined.set(salt);
    combined.set(iv, salt.length);
    combined.set(new Uint8Array(encrypted), salt.length + iv.length);
    
    // Converte para Base64 em chunks para evitar Stack Overflow em shards grandes
    return uint8ArrayToBase64(combined);
}

export async function decrypt(encryptedBase64: string, password: string): Promise<string> {
    if (!encryptedBase64 || typeof encryptedBase64 !== 'string') {
        throw new Error('decrypt: invalid input — expected non-empty base64 string');
    }
    if (!password || typeof password !== 'string') {
        throw new Error('decrypt: invalid password');
    }

    let bytes: Uint8Array;
    try {
        const str = atob(encryptedBase64);
        bytes = new Uint8Array(str.length);
        for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i);
    } catch {
        throw new Error('decrypt: malformed base64 input');
    }

    const minLength = SALT_LEN + IV_LEN + 1;
    if (bytes.length < minLength) {
        throw new Error(`decrypt: ciphertext too short (${bytes.length} < ${minLength})`);
    }

    const salt = bytes.slice(0, SALT_LEN);
    const iv = bytes.slice(SALT_LEN, SALT_LEN + IV_LEN);
    const data = bytes.slice(SALT_LEN + IV_LEN);
    
    const key = await deriveKey(password, salt);
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
    
    return new TextDecoder().decode(decrypted);
}
