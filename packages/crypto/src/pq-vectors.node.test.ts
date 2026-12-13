import { webcrypto } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { expect, it } from "vite-plus/test";
import { verifyComposite } from "./pq-suite";
import { decode, encode, encoder } from "./primitives";

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  return encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

// NIST ACVP internalProjection.json, tgId 2 / tcId 26 in each named directory.
// https://github.com/usnistgov/ACVP-Server/tree/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files
// Compare SHA-256 of the published binary outputs to avoid embedding expanded keys.
it("matches ML-KEM-keyGen-FIPS203 for d || z", async () => {
  const seed = decode(
    "Zi-ZHUTITSWA3Yk5OWjsLd0zuQUZXDWW7FKTzXFPeMvIQ_VYPTG3WTwohZ2joSd2TRJDUranzFuH10_8IolOBQ",
  );
  const keys = ml_kem768.keygen(seed);
  expect(await digest(keys.publicKey)).toBe("HTb64DaKkQcZsKfxhSTQxNS62fUxprg9G2GtLDfhsWU");
  expect(await digest(keys.secretKey)).toBe("yQgKtk1ELoIVY4N9QhL2Ee4PfN7KJx5_liOkx90sWmo");
});

it("matches ML-KEM-encapDecap-FIPS203 for ek and m", async () => {
  const ek = decode(
    "AYofweK9LIYJnKFVgRFmHfyIgyQZy-sJ5TU8DSEP57hGCAeTj2lCR7mrWfMCQQiEhYatJ-N2_Eq8o2owBGMBW0cO" +
      "gZq9baRRoAyhpMqF_ascNIsGQMA_ZCJeR1lX5RXCCRxMe3wDB2Yqc0zJw5ptvzCFp6Zxy8ReQSRWDUuazvmby_Q2" +
      "T7We9yW_fmjEHMUt33iKtwwIvLhyNEJIS9tOrThjo8zDhcg9RmqsGSCoJcEgg4QFn6w1NRbNJZy6W7E_gFLKicTI" +
      "zwMpBkQtYjw_rQIRKhdldtwK88Kw9SyzPWkXjQnOulKmQch7ITOMZvGw-MejnORqTDMEfwpdDzSzhXRh3Ac-O0yO" +
      "c-RTyOCfnCsoPTSeMEyNH0pztFAmuEd-IXoLooZpQQuROSjM2wOu_QyLSuXIxBZeGALDNNaPU_W_2Gqh70Mug7ir" +
      "NBV6J-eCN8gbpwyO0hgn_ihJxScfRDIYsRK0_sZglbdKZMupqcB3E_zGRgJXhxgtA1ieIJpetnGDO-pZ9kk_pGQz" +
      "k-NFeeiK7UTFu3fJ_WuPTiFCJ_gl-OIhNVMNlMGewwlQnaCU-bOpJyEXYXEy0PFsfXi7VhRbO9Jr4zrGg3mk74G_" +
      "NIvG9PkXjEqFQRtc68wC3hDA2xM7K2TJYVS0zki7d6yxMPMAX5CBDkqMAsqBqReKGdgc06EgkgCIsYMilimAoMN2" +
      "fUmlspMT6MZYdWdXdPWzTCoqA6wqsRWV6uQ-HSw9X8dT2kVM-8o2AaunoTDP-EpuqCUm_ajC4mejngVM5DFn47ep" +
      "C2CIZGx4bgo8DUpODSQnnKhX8FOe3golNqy9H-JdsQWhdLq7L1tGLvBbS2GBjbYNJhqVc3sGWcN20lifeHofUYfO" +
      "oNRFeBkoKayMuQid1dleAziOhmAClIaaiLhYPEnDATp6kBKZeqMUQUCaZMYRVBw-cLVdKPqD3UttAqszFHJPsrYL" +
      "OPXNtvZH7AZ8gGl7i_G38KuHU5GdkLJJZkl9Lka2lSlmz7ykMpa6TtIVFPmRrvcFo5oC7-htHcVHYixIF2cWVlA2" +
      "_1SSN1ghjsCHL6BkM4Kj_lOSyzJrR7zBPVoWlWyTMwtE9DRTFLXICtwA40J7o6YrOeVXl4FZH3GSXHu-JGoKrhGb" +
      "GGV1H-sn0oC9MWATACSWufeSmGmzCPdsxVkKlvVLsNrCijI4MaJRsuZdo0FScukbsDRTtxJ1vuyZcxiwjDJySCCK" +
      "nXuj2OlNXzHB9PBHbcSK1Uc_tmYiQ9ccmTmSbWeD93S9cjcYiwtYW0MV-iCbLniYD_hYY3LLkmoO2XoBitHD4IIK" +
      "u7Bdl-bPf0KxYNh04nA3FjpinSsehIUc7ieTcgET-vi3n6Or8jJEi3HLpukxEgvOqhNj-2eJhaIIArxvtaLIRroc" +
      "QEy-ChudpsSCsAoojfEdR8kGrsYygbFw53W8dVWlD0nIyuNpi7NypEckKsIqg2zEUZt7U7oewCtYOkMg85pO4qyA" +
      "2plOmJyMiIkcIscgwucA2KQ9hZocMCtYujGowOCry7u1dibLauoPmJjD2Z13VL2up8B7IfI7iZ2wlTnkoCE",
  );
  const m = decode("5v2_K_pkvurA_ItUa995AEoiLgqjciWPH0AyRmAyWN4");
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(ek, m);
  expect(await digest(cipherText)).toBe("uuYr9PHm-9qwlCw_uhXXheIbfuw32C7Uv84kut3JGnA");
  expect(encode(sharedSecret)).toBe("Ne8mumBZhxRJ20Nnt2qsIDhp51Ni9uaveGSvbg3iLIg");
});

it("matches ML-DSA-keyGen-FIPS204", async () => {
  const keys = ml_dsa65.keygen(decode("ifpoxPuR70uZiB_uycEBubWDh9IKxJBn_NCUjuY6vfc"));
  expect(await digest(keys.publicKey)).toBe("Lhznv0-p6P6VIi7nPnJlaz_aDBW18PwPWQb0ogJUyec");
  expect(await digest(keys.secretKey)).toBe("YtMsgr-2qC3Y9lfDQ2tSzcMQH8k9-BPRXDrm_TVQitg");
});

it("exchanges ML-KEM-768 secrets both ways with native WebCrypto", async () => {
  const { subtle } = webcrypto;
  const kem = "ML-KEM-768";
  const seed = crypto.getRandomValues(new Uint8Array(64));
  const keys = ml_kem768.keygen(seed);
  const recipient = await subtle.importKey("raw-seed", seed, kem, false, ["decapsulateBits"]);
  const sender = await subtle.importKey("raw-public", keys.publicKey, kem, false, [
    "encapsulateBits",
  ]);
  const js = ml_kem768.encapsulate(keys.publicKey);
  const opened = await subtle.decapsulateBits(kem, recipient, js.cipherText);
  expect(new Uint8Array(opened)).toEqual(js.sharedSecret);
  const native = await subtle.encapsulateBits(kem, sender);
  expect(ml_kem768.decapsulate(new Uint8Array(native.ciphertext), keys.secretKey)).toEqual(
    new Uint8Array(native.sharedKey),
  );
});

it("exchanges ML-DSA-65 signatures both ways with native WebCrypto", async () => {
  const { subtle } = webcrypto;
  const context = encoder.encode("COMPSIG-MLDSA65-Ed25519-SHA512");
  const dsa = { name: "ML-DSA-65", context };
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const keys = ml_dsa65.keygen(seed);
  const signer = await subtle.importKey("raw-seed", seed, dsa.name, false, ["sign"]);
  const verifier = await subtle.importKey("raw-public", keys.publicKey, dsa.name, false, [
    "verify",
  ]);
  const input = encoder.encode("interop");
  const js = ml_dsa65.sign(input, keys.secretKey, { context });
  expect(await subtle.verify(dsa, verifier, js, input)).toBe(true);
  const native = await subtle.sign(dsa, signer, input);
  expect(ml_dsa65.verify(new Uint8Array(native), input, keys.publicKey, { context })).toBe(true);
});

// RFC 10073 Appendix E, id-MLDSA65-Ed25519-SHA512, pk and s converted to base64url.
const publicKey = decode(
  "lJHqFchj4m-jxLow4ARGz_Vgrwa0hpIrPMgTOBx6DouPmdO0P88unCWMDtG4ZFkRAkghkdXzsNTNqXzNws_PypD4" +
    "w86l-KOGB_DrAJMZZK_Y3ndi6P-GQPbsOu_yoaHbiSFPb1g54PB9F2PxtNj2IvDwXmx_96weIwpf_FgKzbe5S6AA" +
    "8wGfS-B55YV0__-Pl2xPOiGjs6f-XiIrwi1aLsm1sRjT2ZUqnXGXGwK3CbOFDnTyreR4ZRlrCVvTAYtkkhEMZbD7" +
    "NML6HhD6LpyRAfdm8DKcvaSSekOdf0KIPdBJQ0df5BS5XOoW3SUzSDHmEa8K4B3j0x8VdZdIDjH9qXGreJpH48ru" +
    "zC_P-URwNihiS9jZRZJkg3kZrbnBMXEQTCfM5CCx9_sU4Rm7WVHSPkGsaSRIHbcZSN3xBzgW-ZvdaP7e-SGcqdV6" +
    "-KTUSZlOMknc2-_VpZ-vuL8AAUcYKQnnsg0zRSkWpgNRxtKpuCiZwpoSfF2GFdrr44TvZ6zpQym8EuhzZEy0JCjM" +
    "zPuRd2OCPQm4JpIvRwnseJZ6IDdT0g2ji_pFIo2TdXzs1SmiemCyAPSGTQPUD3DDOXWvbTuncOA-bCbXpv6NbCtZ" +
    "ESIZBLb0XH3Wh6xrjq26KSEx_cWIQadiY7l5drmm_3oFFkWbkgC9Ohi6wH_VnXrcXfHoMLJZdRh36sD8S7YGTBjZ" +
    "5wQQqjEqU3eZt-HZ_MUyU4YAF10eunWOyhEKx73atWleDEilbqbgLmAvmh0JC3EuCvPYQIEe9pjNP6-2SKTSTPS3" +
    "FmVJvlxwRyVzFiSiR9ae3qYCbiopTHW74LNZPPq7gIe6PQBYXEX4P_9v62AYsd4uOaQf8_xURZuEbQxyBQnKAyhw" +
    "_h-5lqMEgoRndJBFyCspeQUFKV1PTpKfDzx_8vtJwKoknEYrCJ2LPqlC0dgFUIcFy5T9jMGDuVfJoX2L2XwIHw-m" +
    "hSar3iKUDfFsOrculjZPTocLfghaO7UL-76PdmTuT9ZzAAHS3odX-w-xn73iagS0Xy326_oySZdsY247Uf1RXBAE" +
    "RWKVolclnA9OpRrY9H1HgyWa05hw1GXDnFivAWSsLO6pqOhc2MFuZ-kpjJY5jQlW1IWecxYWtVhzxdJQlRBZisBL" +
    "K55_0AUc5EbWepCNl6OCpi5l49T8TU1DJbZy4VxYg5KiTuoB3vZzHs4Eqb25V4QnB7rxA33ZN8fNFfxeUlDvQkOT" +
    "PJ9H-HfA5QAE3xFHK9ai1QcR4Jjzp6--eKG9lYAgxQvC54yLLMoUGtpw9mL0iAF_Q3lgp91kn0_5B1FJsKg6n0i4" +
    "84o8fHxFlcMVb5d_N9qQYvuqZV1qjjMrs1h0jBISA3xMmKKuZnUyvJVjOUOkeJ3ys-RTGjmmfr4CW_57FBVbv2FV" +
    "G83YjrFI9ZfW_Fly4wbatKTXTyEyuy24MJO-l5HyD1ZBAJPVkYMNjmfXjxg4DwqWCykFaS7mbfHyfpUxPDxOvv8z" +
    "yQeNl73mOnUQyvMbFwXYH9tXNpBRa51j_6odj1WdYwXHWlvIX0yyeG2pf7n-15qea5t_S270KVXV0TpA-YP3vuEH" +
    "vMqunLEMXoRYtc-8QkGKHGA1Mg7gktc7QwZiZDxbczqMk3a7UHrzP1Vix7BnZFDxrqg1McpTwUL0132I46AcNMm8" +
    "olftt_mcVi3y9S-1Dtfp9T9TiHvDc6JiYMiTqppqHUB2Td2ozB8QJknj9SDI3PQ5eUwjzQR-DCFvolAkNVL7c-k3" +
    "VVuOAO8Pwt3mcQx_JbVbbE2ZYL2028RYi5Piw8JUDAN2q-nG-0XdyhtkMnoDUx8xVzrPbQvNmhpZ5Klita9O8p9N" +
    "5YkVZ-rNgPV1-fuleGINKuVK8GVsMhOi4DErKg7QIlXOGWzkW_6IMpMYOJ53CVFpDbKlwq7NONKmqzeUwgaVWe_b" +
    "1644knSdnyDcpg0S49Re3-294Qa12fHsg1PbVgGyLuo0qdBSmr-YBkHFHiTplr6oGKfBqfqjZWMCwnWyCLyJsylq" +
    "jnbHRrgfmpujTWIg7d77qBaBHfVLi8Nb3CsxMwmI11Vmlr4Px4aYXdtKnxaQ9earCTRv244JXw0KXvi4jl-owWp8" +
    "DdLQ3JFAfZmN82qDcz1JaOTraV2uMJFmsfI1A6Qg126L6lW0pTdjI__7MWtDzTatxbAJvTCZrhGEVQYSztJT2aLr" +
    "UcgOYrmOiOH6VpDKtnYomnbiJGhHM546GqOwjoN9U91gMF6b2Alfkjx-sPtyMyUlAXJjknUQ35UJzMsGxlFmDdl5" +
    "V6UFdFJAZUURQiUIKwDg1l24JtK6Or4llhSckJ37CGtjU8SwsEe09C_SnTXHP61uUMgeCfKhZVUIjZM60nwyxq4A" +
    "X3NMXTekAz_j4UvrKybfyueWKiiJ8dwmmHamfFLKkNjboAjq0EJzlyfFB62F7asCE9RiUpmcAGag9Dzuf-Tn35MM" +
    "ir_KT1lMJMqmyO418uL8DnrMzrMONeTEUqivkv9mcvI2lk97DANDBXLCvq_TNF_PZxjlGu8wxg9PrJ-VgM7RQp4_" +
    "8_COtEmbqobGzRQTvxg6qP-Drz3-fiIUIvsWwlWyxHk3P86gKZJCyBTqGIGD-DYnsTyWMDrhIcjcHh8brfzIP_vV" +
    "2FBP2g",
);
const signature = decode(
  "Fxh_AyW-vDUEOBaRjZgvhcgBJWxZG7F3srk-MQFAn86a2iNyE4ao4VordDdneekbIWRWOZlL7oRTdG-LzOjaEajD" +
    "IYyBpbnoOWRfJueizqcfa9J0hs9E-Yy83JPRDlyLhm512PgF-N9ng8b13ThGqd24xRaMVg4J7M2sZePHfLsURo76" +
    "MQwyzMI3SuBzan1wQyfxHjxcdPGo87gXQBmkWYpbx4lbSufgf2jSfl92YItblKAyN6Dk5aU_VOwb3cp75eM-TS7J" +
    "pKX8HIg0bkUj2Oqwymbr1a8JMbk7W7xMU-OcAFRcAj-e7Ju1-TgPGm7IfDKrjLD6DVs9MwZ4fnr5RnoyIVWBQ-vb" +
    "NGL6EWRjGJc1a7WHBVAbHDrNv1o6Rb6cwnGMv-wBUBh2Gn4a0_jgIBZx7beVWF-1EwOReswwuYRHi6vmtIkXkmi7" +
    "Pa9TcTcDyjTA1FgJxhpke0CMWY4kHcs4-2oFMcsnhpx2H0ck_8XTTg0maM77QQHhmkd5RVdAMGnbjaTSQPNOo1ot" +
    "HSNL-kp8TILiOoCeoRKzypTRfJ8wM9rniqAzzaYW9YfdjKOBt5acMkCvSx0bUuF53V9nIgLgAOZFx2BV2MBJQOiC" +
    "95SnJpJ8SMSFuQJk6OSLy0crn8mW42D41KSGzoxTShQMu3S0v-LY3it4ixggFQUhQd1urVpKD0Iu4u7AZpg2G_G9" +
    "J9cjDp2met8F6BjEKKZbVZg1YuhnPiLIRc9XhTHAtpEajjwmOiShljrcDu5zYk-TB_3nbCCz6m_gy0BEw4LCuiot" +
    "KqBrSR4EnrgjTSfBRDXEuSFy-krJ6tHxnHKkwbxqLAeXkPOP7KX8OnzotuyethttX4JUg06UfS9TVGS9jy7dTLJB" +
    "y0VvZZSDnyfK1lyfg4pFcPGGHlyH4ie8vlryIpXbOjsM2CdaJDYhG0IPOSJgSQJUUWIsL6wFv7vcLpAdPlOKo8Ps" +
    "Bqp6dOr2JEH3xHkADCU3aQtibuT25KZNmYLaanb8_vwCjgFcLa2lheCaKeHwPRwqKLU9bJbX9mPJZ_3_MVk0ocyZ" +
    "b_Il1pEQL0oKkpcpX__xGggJas1CtvQFRJPtJNDe_ssnhGQ7yfHzA1F9Tc9jCfhHM3xFwXwypoeV1RbpPxXdwQUf" +
    "LzYNVfVlHblftQTYjfBAmtQvnnAVExwPUcPhP6JCrIczDU4lWP55xJf9bpNd43_-_6ubp9tv2YTQev31xM937nVZ" +
    "qBDOPozJFSZaGnuq9p-WIFiYMtjfhK2J0aTWQWpDIpIq8r1uGznkSjI_NhUmupVNzG5elBxSrTfJIhzel2XNKZt1" +
    "yDklX8GaDDlrK9yRru6dSmbHNnmPO1qgfNjey63vf-edoWmrCzUVDt74rBAzkhVEvMwved_c1n0BVKK6TLlgzFI1" +
    "U0DwI29wYiBqulMIeATORHAC6oFRNE4CQk_fgWxJco-rAKPFm_16S5eT-iNSUhEwQ7DRcrFuEY-Ao8negVJxq5PM" +
    "XhiKI1MU02gFoYMEmQi-DriHMLAQerKlUJ2P7ecRyOCy-TETlAsyaJHwlDrlQbAEVnIHidzILHMjRHW6qjEPZ2yA" +
    "Yins0l2n_shsQwZwD8sT-H8ya4JieOto0KpI1nHntvM9u4RgJaQBnIeuPWbQMYCXY_6ah0_L4-gnIrm6yM4G6l3v" +
    "ovupqUnrWO9t3MIXATDoaYu-iSFd1iYNEy7PPLVlXott5zs9TMTdlMJZhnnwEr2jiuwvXoPV6Gr4_CLUXzw0N2So" +
    "4nHwBbDeSWeq9DCVJ3Knrf_mMhunONK81NZj03nBSKuEtwPZKhtRVugTKNSh88FMXnymc-bxNNydhGW66fBw-dAF" +
    "UOPDh9HYAIBSpLuPHBOxsHd-5eALled3gjnSHh990tTlfc4eBG0ncckOQjKn9MWejU4RLydc0nWhsKzJ_zFicix5" +
    "mH_cjUoas6ejhUPP_e56sy7FTnqK6V_nZ_l9bfCdpmjkn6ii1iXpLVzDlPjUjBGwZqG4NO4-hEzqO9CmPk6mErjL" +
    "v_DwxLAOIK2gDr9w7EeAt42kM8pooLK_FwGiT5s86d5QNwS3gXsIGjzkkYG3uPNaOyD_mUH2XnLo0WI-ZW6YwIUw" +
    "Z90XIE_cvoJT-I-b-vRlCz5uubESAUDv2N9LSrxZkRK-kPJJGXJoLM_vJ6eZfNUH00E2_t8_wThXlh4T-WeMO5QT" +
    "o4Sb01CXWzpUpXRmwxxLm72duZLVo2ewDlUula1IBMU4UOPIzghJQ1Y41lPX0nbdm4xC_pZVAYMt5WvrHWL9sA_A" +
    "6EJ7REpQ8e8WNRZz804UDr9odecF2O65LSKZTT0362UqibVwsDkAa2paxn62luSAuC2jicLCdXBga5Kz2HGjccZo" +
    "Uwi0sAM0wtYe_5cEulzOQAu1YrvNoJpI7AlIIYukEesyRvykbGG9iL5Rq0lctWk00J8I_u7wOnxJbQwjPnRyNg98" +
    "8C2fEELR8uAXd2KU0-J3zK7tqxNQs1AN9iqGJuObEWj9H0FRc5pQ3sloY-HBvKEcy3sz_2CgMwpqt_m5NonLvQIu" +
    "ibbKut2xR-moa4YoJO54qKnBVjPXHZy2glgVSLMJbcMfDfyN-pJKWl64b9x5F19D_wUCL0FuwQ01uLCrs3dg7jcf" +
    "MXOzx68GVzA3vBBxoatpsCZnHVNHna-HPhmonNaZD16unsJZqQ5KF5dKeqJys4eC-wsEMP0-w0v7H2Ta0XbLK6gn" +
    "56FNeBXNCBAoHVmQk0Q5nLmP5Zv7xmIyIMS7Lqvp2yb6GHK2n2Qv2-tKYbIEfq-l4FIMp8_2x7tcaCoBDZ6NAMae" +
    "lrk00TpkDVUXIauNVQE1omyzt_4wE16n86YnjuChvC-sLkEntsaAEnKHANqIzPD_WeM_9LASJzcedlufqbGA2igK" +
    "38twHJ1vBwHtaKCYx6CzoQvOh6SydXxRD4hMHprSlBUtv76mxtBxEeBkg8iBLNVhmEVTqj70BrsyvoKBp7DMivgW" +
    "n_8vG5FiZ0lLAJwR_49MpMFKGDyfgms7xWbBmumhYHlwIDKTH-wQ0DU-RVcyJ24ETMbrPL8BDjE6_7Zj_xa3mRuW" +
    "BOYkkpd569fuE_lUWohiZQ-3UAg14JlMsFvNLTAd1DZPhR_G6lqNy_fe6NYnfUHM-qbJc4aZCrvsZzi9_751ytzm" +
    "xKCEqaujeIVCDjmKg6BZfs8RAWQ0AVYhb42MAAnTt2iqgrtSUxljuuaFZHnjtMubokO5EJvQzGTg2SD2hYEWG6XR" +
    "VnMFWKMzDHDVQLbDvn91znvMNABXZMp0WWw4UaxwBa0u3AeIHnlg6sxoFNiz9WcaGAu2trHDgjdO1wsCmxulunxz" +
    "mOkBIO3Varc7ctvTtI10yWCfgMJHTXH4aCTbutUIgBw9jF2-SZMurzvrygOWjhCaew8PopVJ320XUzOrKYgiF9Qx" +
    "_FhZR0972atOq52HdODl_WXy2tk2rzP1LNHWhy0K59FwiUNubWa3q7ZTZ0saGA9c0e2QbYGAc9MgMKXB9mthuLda" +
    "7V35EhM_MAHEZ-8Qk75GYPu3Ef8_nJzEYdJGKliNtaFY-iUZutWLNuMEQcIcuRmBRhFHnI_75akCSqI2v6Jxe1n4" +
    "h_TzNqpsC8shZ7ewsJVNDQ8xucysUPjqVhQ6pNMhyddUSo-ajJm9ZOXHXTmgGOS4dtFajI75QAHxyzEMPCg7AMTQ" +
    "1JOV2SOtgqBO1MhEKJIC2G46ZCW0MTklRdQ-VgcDe5Zd4zvy3qYHv_J5cKy8OiLZ_90BNR8_eh1zycRG9BLED5nN" +
    "JzpXZZmKgbTrfIPdHtjo4Unv3nXvn57_x-FKegcblMPlUZemQmxSF0OY6v99-HXQ7I-sYY0tK9j8L1vzUkUonwUB" +
    "Ca0-hQx6elg7OMJ2hLTBFP8kSdI-y7qN0TnY0SL6eQm1ayMBkK_geJpMyKAHpUMM8WHR0wJgWz2kuBFNbT6GDtF3" +
    "f9vqU7-a9NmuzcUixiDIzEnFAyKeN0SFIDkejIkapjAcrFuWRN8lCs2Sjzwh6LQ5Tdv3AhdO5bgNh9aRULWYjXqk" +
    "05kVLZxv6ONuWhNYWRhVG2wxBme9kF2u6PKxbF8yjmfkTdn_pVyyQKgRzlCmVPX0Qu0bFAjXmhgc1lzQYBkCMWrv" +
    "IlN54-a2FxN71sMELqf6z9cJVPKSQt5JzgTIOHygYlCtQqZ1wynsC_BswnYkT15lJZsPaz6MQxiJwmOR4XuXhDrI" +
    "1pD6BWkk1FAfzBnIS0sPVgE0yqqhxoL2WlVQqf01aa43kNoZHwHE0fSJnynk4gRcBsinWHmw_Agi02lytNddP6PU" +
    "KsNROGeRZaq--AXJLrwaO22NrdkEBy0xMjU9T565FCxKdhYbWOABAhMfcrm-y8_R2f0OOWV5jrTR2e4AAAAAAAAA" +
    "AAAABhAUGCQtS-Qwp2u3GEqTvmduwfKip6qsRtx1CHyQ9MrV7V3OiI3kb7N99IqGEHLedwNnzpChbu_EjLW1gNeh" +
    "m0bSGvlKBQ",
);
const message = encoder.encode("The quick brown fox jumps over the lazy dog.");

it("verifies RFC 10073 and binds the context", async () => {
  expect(await verifyComposite(publicKey, signature, message)).toBe(true);
  expect(await verifyComposite(publicKey, signature, message, new Uint8Array([0]))).toBe(false);
});

it.each([0, 3309])(
  "rejects an altered RFC 10073 signature component at byte %i",
  async (offset) => {
    const altered = signature.slice();
    altered[offset] ^= 1;
    expect(await verifyComposite(publicKey, altered, message)).toBe(false);
  },
);
