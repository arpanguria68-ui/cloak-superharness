// SPDX-License-Identifier: AGPL-3.0-only
// Made-up workbooks of different kinds, and each way an agent's tools print a table (tests 136-138)
export type DS = { name: string; headers: string[]; rows: string[][]; secret: string[]; keep: string[] };
export const datasets: DS[] = [
 { name: "hr", headers: ["Emp Code","Employee Name","Work Email","Phone","Department","CTC","Joining Date","Reporting Manager","PAN"],
   rows: [["E-4471","Pooja Venkatesh","pooja.v@acmesoft.in","9876501234","Finance","1450000","2021-04-12","Rahul Bhatt","AKLPV4321Q"],
          ["E-4472","Siddharth Menon","sid.menon@acmesoft.in","9123409876","Engineering","2200000","2019-08-01","Rahul Bhatt","BMNPM8765R"],
          ["E-4473","Gurpreet Kaur","gurpreet.k@acmesoft.in","9988776655","Sales","980000","2023-01-16","Neha Joshi","CQRPK1122S"]],
   secret: ["E-4471","Pooja Venkatesh","pooja.v@acmesoft.in","9876501234","Siddharth Menon","sid.menon@acmesoft.in","9123409876","Gurpreet Kaur","gurpreet.k@acmesoft.in","9988776655","Rahul Bhatt","Neha Joshi","AKLPV4321Q","BMNPM8765R","CQRPK1122S","E-4472","E-4473"], keep: ["Finance","Engineering","2021-04-12"] },
 { name: "clinic", headers: ["Patient ID","Patient","Age","Diagnosis","Doctor","Mobile","Visit Date","Bill Amount"],
   rows: [["MRN-88120","Anjali Deshpande","34","Type 2 diabetes","Dr. Sameer Kulkarni","9822011122","2026-10-02","1800"],
          ["MRN-88121","Mohammed Irfan","58","Hypertension","Dr. Sameer Kulkarni","9765432109","2026-10-03","2400"],
          ["MRN-88122","Lalitha Raman","41","Migraine","Dr. Priya Nair","9845098450","2026-10-05","950"]],
   secret: ["MRN-88120","MRN-88121","MRN-88122","Anjali Deshpande","Mohammed Irfan","Lalitha Raman","Sameer Kulkarni","Priya Nair","9822011122","9765432109","9845098450"], keep: ["1800","2400"] },
 { name: "orders", headers: ["Order ID","Customer","Shipping Address","Pincode","Phone","Item","Qty","Price","UPI ID"],
   rows: [["OD-552019","Vikram Chauhan","Flat 12B, Lodha Palava, Dombivli","421204","9930012345","Air fryer","1","6499","vikram.c@okicici"],
          ["OD-552020","Nisha Agarwal","45 MG Road, Indiranagar, Bengaluru","560038","9008123456","Kettle","2","1299","nisha.agarwal@ybl"],
          ["OD-552021","Tenzin Dorje","House 7, Development Area, Gangtok","737101","9476012345","Blender","1","3499","tenzin.d@paytm"]],
   secret: ["OD-552019","OD-552020","OD-552021","Vikram Chauhan","Nisha Agarwal","Tenzin Dorje","Flat 12B, Lodha Palava, Dombivli","45 MG Road, Indiranagar, Bengaluru","House 7, Development Area, Gangtok","9930012345","9008123456","9476012345","vikram.c@okicici","nisha.agarwal@ybl","tenzin.d@paytm"], keep: ["Air fryer","6499"] },
 { name: "loans", headers: ["Loan A/c","Borrower","Co-applicant","Aadhaar","Sanction","EMI","Branch","Remarks"],
   rows: [["LN0098812345","Harish Gowda","Kavya Gowda","2345 6789 0123","1500000","32450","Mysuru","EMI late twice, call Kavya"],
          ["LN0098812346","Shabana Azmi Khan","","3456 7890 1234","800000","17800","Lucknow","Closed early"],
          ["LN0098812347","Joseph Thomas","Mary Joseph","4567 8901 2345","2500000","51200","Kochi","Top-up asked by Joseph on 9447012345"]],
   secret: ["LN0098812345","LN0098812346","LN0098812347","Harish Gowda","Kavya Gowda","Shabana Azmi Khan","Joseph Thomas","Mary Joseph","2345 6789 0123","3456 7890 1234","4567 8901 2345","9447012345"], keep: ["1500000","32450"] }
];
const pad=(s:string,w:number,right=true)=>right?s.padStart(w):s.padEnd(w);
export function pandas(h:string[],r:string[][],noHeader=false){const H=noHeader?h.map((_,i)=>String(i)):h;const R=noHeader?[h,...r]:r;const iw=String(R.length-1).length;const w=H.map((x,k)=>Math.max(x.length,...R.map(row=>row[k].length)));
 return [" ".repeat(iw)+"  "+H.map((x,k)=>pad(x,w[k])).join("  "),...R.map((row,i)=>String(i).padEnd(iw)+"  "+row.map((c,k)=>pad(c,w[k])).join("  "))].join("\n");}
const q=(c:string,d:string)=>c.includes(d)||c.includes('"')?`"${c.replace(/"/g,'""')}"`:c;
export const formats: Record<string,(d:DS)=>string> = {
 "pandas print": d=>pandas(d.headers,d.rows),
 "pandas header=None": d=>pandas(d.headers,d.rows,true),
 "csv": d=>[d.headers,...d.rows].map(r=>r.map(c=>q(c,",")).join(",")).join("\r\n"),
 "tsv": d=>[d.headers,...d.rows].map(r=>r.join("\t")).join("\n"),
 "markdown": d=>["| "+d.headers.join(" | ")+" |","|"+d.headers.map(()=>"---").join("|")+"|",...d.rows.map(r=>"| "+r.join(" | ")+" |")].join("\n"),
 "json records": d=>JSON.stringify(d.rows.map(r=>Object.fromEntries(d.headers.map((h,k)=>[h,/^\d+$/.test(r[k])&&r[k].length<9?Number(r[k]):r[k]])))),
 "json lines": d=>d.rows.map(r=>JSON.stringify(Object.fromEntries(d.headers.map((h,k)=>[h,r[k]])))).join("\n"),
 "python tuples": d=>[d.headers,...d.rows].map(r=>"("+r.map(c=>/^\d+$/.test(c)&&c.length<9?c:`'${c}'`).join(", ")+")").join("\n"),
 "python dicts": d=>d.rows.map(r=>"{"+d.headers.map((h,k)=>`'${h}': '${r[k]}'`).join(", ")+"}").join("\n"),
 "powershell table": d=>{const w=d.headers.map((x,k)=>Math.max(x.length,...d.rows.map(r=>r[k].length)));return [d.headers.map((x,k)=>x.padEnd(w[k])).join(" "),w.map(x=>"-".repeat(x)).join(" "),...d.rows.map(r=>r.map((c,k)=>c.padEnd(w[k])).join(" "))].join("\n");},
};
