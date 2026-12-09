const mongoose = require('mongoose');

// Valuation fields that were stored but never kept up to date. Values are computed live
// (services/portfolio.valuation.js); older documents may still hold these, so they are
// left out of every response. scripts/unset-retired-valuation-fields.js removes them.
const RETIRED_FIELDS = ['total_value', 'profit_loss', 'profit_loss_percent'];
const RETIRED_PERFORMANCE_FIELDS = ['unrealized_pnl', 'total_return_pct'];

function omitRetiredFields(doc, ret) {
    RETIRED_FIELDS.forEach((field) => delete ret[field]);
    if (ret.performance) RETIRED_PERFORMANCE_FIELDS.forEach((field) => delete ret.performance[field]);
    return ret;
}

const PortfolioSchema = new mongoose.Schema({
    user_id:{type:mongoose.Schema.Types.ObjectId, ref:'User', required:true, unique:true},
    name:{type:String, required:true, trim:true, default:'My Portfolio'},
    currency:{type:String, default:'USD'},
    cash_balance:{type:Number, default:0, min:0},
    total_deposited:{type:Number, default:0, min:0},
    total_withdrawn:{type:Number, default:0, min:0},
    last_updated:{type:Date, default:Date.now},
    performance:{
        realized_pnl:{type:Number, default:0},
    },
    is_active:{type:Boolean, default:true},

} , {timestamps:true, toJSON:{virtuals:true, transform:omitRetiredFields}, toObject:{virtuals:true, transform:omitRetiredFields}});  

const PortfolioModel = mongoose.model('Portfolio', PortfolioSchema);

module.exports = PortfolioModel;
module.exports.RETIRED_FIELDS = RETIRED_FIELDS;
module.exports.RETIRED_PERFORMANCE_FIELDS = RETIRED_PERFORMANCE_FIELDS; 